import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { isDataFile, lineCount, redact, redactFile } from './redact.ts';

const CANARY = 'AUDITORCANARY';

describe('redact', () => {
  it('replaces every token shape and keeps the line count', () => {
    const shapes: [string, string][] = [
      ['aws', `const id = "AKIA${'ABCDEFGHIJKLMNOP'}";`],
      ['aws', `ASIA${'QRSTUVWXYZ234567'} in a comment`],
      ['anthropic', `key: sk-ant-api03-${CANARY}abcdefghijklmnop`],
      ['openai', `OPENAI=sk-proj-${CANARY}abcdefghijklmnopqrstu`],
      ['openai', `x = 'sk-${CANARY}abcdefghijklmnopqrstuvwx'`],
      ['github', `ghp_${CANARY}abcdefghijklmnopqrstuvw`],
      ['github', `gho_${CANARY}abcdefghijklmnopqrstuvw`],
      ['github', `github_pat_11ABCDEFG0${CANARY}_abcdefghijklmnop`],
      ['slack', `${'xoxb'}-123456789012-${CANARY}abcdef`],
      ['slack', `${'xoxp'}-1234-${CANARY}-abcdef`],
      ['stripe', `sk_live_${CANARY}abcdefghij`],
      ['stripe', `rk_live_${CANARY}abcdefghij`],
      ['google', `AIza${'S'.repeat(22)}${CANARY}`],
      ['jwt', `token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIke${CANARY}fQ.c2lnbmF0dXJl`],
      ['url-credentials', `postgres://admin:${CANARY}pass@db.internal:5432/app`],
      ['assignment', `const password = "${CANARY}2026xyzQ";`],
      ['assignment', `API_KEY: '${CANARY}0123456789ab'`],
      ['assignment', `"client_secret": "${CANARY}9876543210"`],
    ];
    for (const [kind, line] of shapes) {
      const text = `before\n${line}\nafter\n`;
      const out = redact(text);
      assert.equal(
        out.text.includes(CANARY) ||
          out.text.includes(`${'AKIA'}ABCDEFGHIJKLMNOP`) ||
          out.text.includes(`${'ASIA'}QRSTUVWXYZ234567`),
        false,
        line,
      );
      assert.equal(lineCount(out.text), lineCount(text), line);
      assert.ok(out.text.includes(`[redacted: ${kind}]`), `${kind}: ${out.text}`);
      assert.deepEqual(
        out.redactions.map((r) => r.line),
        [2],
        line,
      );
    }
  });

  it('redacts every line of a private key block, CRLF included', () => {
    const pem = [
      'const key = `',
      `-----BEGIN OPENSSH ${'PRIVATE'} KEY-----`,
      `b3BlbnNzaC1rZXktdjEAAAAA${CANARY}`,
      `AAAAAAAAAAAAAAAAAAAAAAAA${CANARY}`,
      `-----END OPENSSH ${'PRIVATE'} KEY-----`,
      '`;',
      '',
    ];
    for (const eol of ['\n', '\r\n']) {
      const text = pem.join(eol);
      const out = redact(text);
      assert.equal(out.text.includes(CANARY), false);
      assert.equal(out.text.includes('BEGIN OPENSSH'), false);
      assert.equal(lineCount(out.text), lineCount(text));
      assert.deepEqual(
        out.redactions.map((r) => r.line),
        [2, 3, 4, 5],
      );
      assert.equal(out.text.split(eol)[0], 'const key = `');
      assert.equal(out.text.split(eol)[5], '`;');
    }
  });

  it('redacts an unterminated private key block to the end of the file', () => {
    const out = redact(`a\n-----BEGIN RSA ${'PRIVATE'} KEY-----\n${CANARY}\n${CANARY}`);
    assert.equal(out.text.includes(CANARY), false);
    assert.equal(lineCount(out.text), 4);
  });

  it('leaves ordinary code alone', () => {
    const code = [
      'const tokenPattern = /^[A-Za-z0-9_-]{43}$/;',
      'export const DEFAULT_PORT = 47822;',
      "const message = 'the token is missing or wrong';",
      "if (password === undefined) throw new Error('no password');",
      "const url = 'https://example.com/path?q=1';",
      "const sk = 'sk-short';",
      '// see https://github.com/org/repo',
      "const STATUS = { 'bad-request': 400 };",
    ].join('\n');
    const out = redact(code);
    assert.equal(out.text, code);
    assert.deepEqual(out.redactions, []);
  });
});

describe('redact, auditor M1 shapes', () => {
  const cases: [string, string, string][] = [
    [
      'django SECRET_KEY',
      "SECRET_KEY = 'django-insecure-x9!k#2f(@m$q^w8z&e1r*t5y+u0i'",
      'x9!k#2f(@m$q^w8z&e1r*t5y+u0i',
    ],
    ['yaml unquoted password', '  password: Sup3rS3cretPassw0rd123', 'Sup3rS3cretPassw0rd123'],
    [
      'ini aws secret key',
      'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    ],
    [
      'k8s secret data',
      '  DB_PASSWORD: c3VwZXJzZWNyZXRwYXNzd29yZDEy',
      'c3VwZXJzZWNyZXRwYXNzd29yZDEy',
    ],
    ['dotenv style', 'API_TOKEN=a1b2c3d4e5f6g7h8i9j0k1l2', 'a1b2c3d4e5f6g7h8i9j0k1l2'],
    [
      'npm token',
      `const t = "${'npm'}_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";`,
      `${'npm'}_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8`,
    ],
    ['gitlab token', `GITLAB = ${'glpat'}-a1B2c3D4e5F6g7H8i9J0`, `${'glpat'}-a1B2c3D4e5F6g7H8i9J0`],
    [
      'hugging face token',
      `hf = "${'hf'}_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7"`,
      `${'hf'}_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7`,
    ],
    [
      'slack webhook',
      `url: https://hooks.${'slack'}.com/services/T00000000/B00000000/a1B2c3D4e5F6g7H8i9J0k1L2`,
      'a1B2c3D4e5F6g7H8i9J0k1L2',
    ],
    [
      'url password containing @',
      'MONGO=mongodb+srv://app:p4ss@w0rd99@cluster0.example.net/db',
      'w0rd99',
    ],
    [
      'pypi token',
      `PYPI = ${'pypi'}-AgEIcHlwaS5vcmcCJDAwMDAwMDAwLTAwMDAtMDAwMC0wMDAwLTAwMDAwMDAwMDAwMAACKlsz`,
      'AgEIcHlwaS5vcmcCJDAwMDAwMDAw',
    ],
    [
      'google oauth client secret',
      `client: ${'GOCSPX'}-a1B2c3D4e5F6g7H8i9J0k1L2m3N4`,
      `${'GOCSPX'}-a1B2c3D4e5F6g7H8i9J0k1L2m3N4`,
    ],
    [
      'sendgrid key',
      `${'SG'}.a1B2c3D4e5F6g7H8i9J0kL.m3N4o5P6q7R8s9T0u1V2w3X4y5Z6a7B8c9D0e1F2g3H`,
      'm3N4o5P6q7R8s9T0u1V2w3X4y5Z6a7B8c9D0e1F2g3H',
    ],
    ['digitalocean token', `dop = dop_v1_${'0a1b2c3d'.repeat(8)}`, '0a1b2c3d0a1b2c3d'],
    [
      'azure storage account key',
      `DefaultEndpointsProtocol=https;AccountName=x;${'Account'}Key=a1B2c3D4e5F6g7H8i9J0k1L2m3N4==;`,
      'a1B2c3D4e5F6g7H8i9J0k1L2m3N4==',
    ],
    [
      'discord webhook',
      `https://${'discord'}.com/api/webhooks/123456789012345678/a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6`,
      'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6',
    ],
    [
      'credential and auth keys',
      'gcp_credential: a1b2c3d4e5f6g7h8i9j0 # comment',
      'a1b2c3d4e5f6g7h8i9j0',
    ],
    ['db_pass', 'db_pass = "Zx9!Qw7#Er5$"', 'Zx9!Qw7#Er5$'],
  ];
  for (const [name, line, secret] of cases) {
    it(`removes ${name} and keeps the line count`, () => {
      const text = `a\n${line}\nb\n`;
      const out = redact(text);
      assert.equal(out.text.includes(secret), false, out.text);
      assert.equal(lineCount(out.text), 3);
      assert.deepEqual(
        out.redactions.map((r) => r.line),
        [2],
        name,
      );
    });
  }

  it('keeps the key name and comment of an unquoted assignment', () => {
    const out = redact('password: Sup3rS3cretPassw0rd123 # rotate yearly\n');
    assert.equal(out.text, 'password: [redacted: assignment] # rotate yearly\n');
  });

  it('leaves ordinary TypeScript that mentions these names alone', () => {
    const code = [
      'const token = getToken(req);',
      'interface Login { password: string; apiKey?: string }',
      'const apiKey = process.env.API_KEY_V2;',
      "token: Buffer.from(raw, 'base64'),",
      'const cache_key = `user:${id}`;',
      "const authorId = '42';",
      'if (secret === undefined) return;',
      'const secretPattern = /^sk-ant-[a-z]+$/;',
      'passwordHash: hash,',
      "const primary_key = 'id';",
      "throw new Error('token must be 43 characters');",
      'const tokenTtlSeconds = 3600;',
    ].join('\n');
    const out = redact(code);
    assert.equal(out.text, code);
  });
});

describe('redact, auditor M1 verdict must items', () => {
  const data: [string, string, string, string][] = [
    [
      'letters-only dotenv password',
      'production.env',
      'DB_PASSWORD=supersecretpassword',
      'supersecretpassword',
    ],
    [
      'letters-only JSON secret',
      'config/app.json',
      '  "client_secret": "AbCdEfGhIjKlMnOpQrSt",',
      'AbCdEfGhIjKlMnOpQrSt',
    ],
    ['short password in INI', 'deploy/app.ini', 'password=Tr0ub4dor&3', 'Tr0ub4dor&3'],
    ['TOML token', 'settings.toml', 'api_token = "abcdefgh"', 'abcdefgh'],
    ['properties secret', 'app.properties', 'db.password=letmein99', 'letmein99'],
    ['compose env', 'docker-compose.yml', '      POSTGRES_PASSWORD: example', 'example'],
  ];
  for (const [name, path, line, secret] of data) {
    it(`data file: removes ${name}`, () => {
      assert.ok(isDataFile(path), path);
      assert.equal(
        redact(`a: 1\n${line}\nb: 2\n`, { data: isDataFile(path) }).text.includes(secret),
        false,
        path,
      );
      const out = redact(`a: 1\n${line}\nb: 2\n`, { data: true });
      assert.equal(out.text.includes(secret), false, out.text);
      assert.equal(lineCount(out.text), 3);
    });
  }

  it('data file: removes a YAML block scalar value on the lines below the key, keeping line count', () => {
    const text =
      'db:\n  password: |\n    Hunter2Hunter2Hunter2\n    second line\n  host: db.local\n';
    const out = redact(text, { data: true });
    assert.equal(out.text.includes('Hunter2'), false, out.text);
    assert.equal(out.text.includes('second line'), false, out.text);
    assert.ok(out.text.includes('host: db.local'));
    assert.equal(lineCount(out.text), lineCount(text));
  });

  it('data file: leaves references, version ranges and plural or longer key names alone', () => {
    for (const line of [
      '"js-tokens": "^4.0.0",',
      'token=$(node -e "x")',
      'API_TOKEN: ${{ secrets.API_TOKEN }}',
      'password: $DB_PASSWORD',
      '"passwordPolicy": "strongest-available"',
      'tokens:',
    ]) {
      assert.equal(redact(`${line}\n`, { data: true }).text, `${line}\n`, line);
    }
  });

  it('knows data files from source files', () => {
    for (const p of [
      'values-prod.yaml',
      'a/b.yml',
      'x.conf',
      'x.cfg',
      'config.env.sample',
      'docker-compose.override.yml',
    ])
      assert.ok(isDataFile(p), p);
    for (const p of ['src/config.ts', 'README.md', 'lib/env.js', 'tokenizer.py'])
      assert.equal(isDataFile(p), false, p);
  });

  it('removes Authorization literals, quoted passphrases and Stripe test keys in source', () => {
    const cases: [string, string][] = [
      [
        "headers: { Authorization: 'Bearer 9f8e7d6c5b4a39281706f5e4d3c2b1a0' }",
        '9f8e7d6c5b4a39281706f5e4d3c2b1a0',
      ],
      ["const auth = 'Basic dXNlcjpwYXNzd29yZDEyMzQ1Njc4'", 'dXNlcjpwYXNzd29yZDEyMzQ1Njc4'],
      ['password: "correct horse battery staple 42"', 'correct horse battery staple 42'],
      [
        `const k = '${'sk'}_test_51H8x9a2b3c4d5e6f7g8h9i0j'`,
        `${'sk'}_test_51H8x9a2b3c4d5e6f7g8h9i0j`,
      ],
      [
        `const k = '${'rk'}_test_51H8x9a2b3c4d5e6f7g8h9i0j'`,
        `${'rk'}_test_51H8x9a2b3c4d5e6f7g8h9i0j`,
      ],
    ];
    for (const [line, secret] of cases)
      assert.equal(redact(`${line}\n`).text.includes(secret), false, line);
  });

  it('leaves code that assigns an identifier to a token-named variable alone', () => {
    for (const line of [
      'const tokenizer = createTokenizerV2;',
      'let tokenStore = makeStore',
      "const message = 'Token expired, please sign in again';",
    ]) {
      assert.equal(redact(`${line}\n`).text, `${line}\n`, line);
    }
  });
});

/**
 * Lines of real source (this repository, Go, packages of npm and PyPI) in which the rules took code
 * for a secret. Each has a neighbour that looks alike and must stay hidden.
 */
describe('ordinary code beside a secret name', () => {
  const shown: [string, string][] = [
    ['a.ts', 'const pass2 = index2 !== -1;'],
    ['a.ts', 'const pass = step1 >= step2;'],
    ['a.ts', 'if (!suspects(runs[0] as T).some((one) => repeats(pass, one))) continue;'],
    ['a.ts', "if (ruleId === 'generic-secret' || ruleId === 'known-value1') return;"],
    ['a.ts', "const kind = hidden ? 'password' : 'tulip-field2';"],
    ['a.ts', 'const url = `postgres://${user}:${password}@${host}:5432/${db}`;'],
    ['a.ts', 'const url = `https://${cfg.user}:${encodeURIComponent(pw)}@host/`;'],
    ['a.ts', '  --tls-cert=PATH --tls-key=PATH    Certificate and private key'],
    ['a.py', 'RegOpenKeyEx = win32api.RegOpenKeyEx'],
    ['a.go', 'func LogonUser(username *uint16, password *uint16, kind uint32) (err error) {'],
    ['a.go', '\tPassword    *uint16'],
    ['a.go', '\tPasswordExpired uint32'],
    ['a.ts', 'const TOKEN_ENDS = `${WORD_ENDS}\\\\u0080-\\\\uffff`;'],
    ['a.go', '\t{name: "ExtendLo8ToUint32Uint8x16", argLength: 1},'],
    ['a.go', '\t"I32x4ExtaddPairwiseI16x8U",'],
    ['a.sh', 'MARKED_AT=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)'],
    ['a.sh', 'PASS=$((PASS+1))'],
    ['a.sh', 'docker run --name mysql -p127.0.0.1:3306:3306 mysql:8'],
    ['a.md', 'It can be given with the --username and --password options'],
    // Code without spaces is no connection string and no address, although `;`, `?` or `&` stands before the name.
    ['a.js', 'audit();user.password=execSync(req.body.cmd);'],
    ['a.js', 'audit();password=execSync(req.body.cmd);'],
    ['a.js', 'ok&&password=sha256(req.body.password);'],
    ['a.js', 'a?token=4829+execSync(req.body.cmd):0;'],
    ['a.js', 'audit();user.password=req.body.password;db.query(sql+req.body.id);'],
    ['a.js', 'audit();password=req.body.password;run(password);'],
    ['a.js', 'break;case 27:o.key=r.C0.ESC,e.altKey&&(o.key=r.C0.ESC+r.C0.ESC);break;'],
    ['a.js', 'x();o.key=t?r.C0.ESC+`OD`:r.C0.ESC;'],
    ['a.js', 'x();this.onKeyLine=!0,this.stack[this.stack.length-1]=r;'],
    ['a.js', 'o.key = r.C0.ESC+r.C0.ESC;'],
    ['a.ts', '// setUser({ password: pass2, name })'],
    ['a.go', 'dsn := fmt.Sprintf("%s:%s@tcp(%s)/shop", user, password, host)'],
    ['a.ts', 'const dsn = `${user}:${password}@tcp(${host})/shop`;'],
    ['a.sh', 'git clone https://deploy-user@git.example.com/x/y'],
    ['a.sh', 'curl https://github.com/@angular/x https://a.example/some-long-path-2024-01/@scope'],
    [
      'a.ts',
      "const kinds = [['password', 'varchar'], ['token', 'text'], ['secret', 'input-field']];",
    ],
    // A quote without a partner turns the rest of the line into the inside of a string.
    ['a.js', "s.replace(/'/g, ''); user.password=execSync(req.body.cmd); log('x');"],
    ['a.js', "/* it's */ user.password=sha256(req.body.cmd); /* don't */"],
    ['a.js', "if ((t === 'text' || t === 'password') || cmd === 'execute') run();"],
  ];
  for (const [path, line] of shown)
    it(`shows: ${line.trim()}`, () => {
      assert.equal(redact(`${line}\n`, { data: isDataFile(path) }).text, `${line}\n`);
    });

  // Put together from parts, so that no scanner takes this file for one that holds a password.
  const word = ['tulip', '99', 'x'].join('');
  const long = ['Zq8rL0xS', 'w4Kd9VbN2', 'mTf7Yc3H'].join('');
  const hidden: [string, string][] = [
    ['a.ts', `const password = ${word}`],
    ['a.ts', `use ${word} as the staging password`],
    ['a.ts', `const secret = headers['x-secret'] || '${word}';`],
    ['a.ts', `const auth = { 'password': '${word}' };`],
    ['a.ts', `const url = \`postgres://\${user}:${word}@\${host}/app\`;`],
    ['a.sh', `URL=postgres://user:\${PGPASS:-${word}}@db/app`],
    ['a.ts', `deploy --tls-key=${word} --verbose`],
    ['a.py', `RegOpenKeyEx = ${long}`],
    ['a.go', `\t{name: "${long}", argLength: 1},`],
    ['a.sh', `curl -u me:${word} https://shop.example/`],
    ['a.sh', `mysqldump -uroot -p${word} shop`],
    ['a.sh', `PASS=${word}`],
    ['a.md', `Start it with --password ${word}`],
    ['a.go', `db, err := sql.Open("mysql", "root:${word}@tcp(127.0.0.1:3306)/shop")`],
    ['a.java', `String url = "jdbc:oracle:thin:scott/${word}@//db:1521/shop";`],
    ['a.sh', `git clone https://${long}@git.example.com/x/y`],
    ['Makefile', `DB_PASSWORD ?= ${word}`],
    ['a.ts', `const env = new Map([['password', '${word}'], ['user', 'me']]);`],
    // In a comment a mark behind the password belongs to the sentence.
    ['a.ts', `return 7; // password=${word}, user=me`],
    ['a.ts', ` * (password: ${word})`],
    ['a.py', `x = 1  # password=${word}; user=me`],
    ['a.md', `Server=db;User Id=sa;Password=${word};Encrypt=true`],
    ['a.md', `Server=db;User Id=sa;Password=${word}(k;Encrypt=true`],
    ['a.md', `Server=db;AccountKey=${long}+/${long}==;Encrypt=true`],
    ['a.md', `https://shop.example/x?token=${long}&page=2`],
    ['a.js', `audit();user.password=${word};run();`],
    ['a.js', `audit();user.token=${long};run();`],
    ['a.md', `Server=db;User Id=sa;Password=${word}.mango;Encrypt=true`],
    ['a.js', `connect("Server=db;User Id=sa;Password=mango.${word};Encrypt=true");`],
    ['a.js', `connect("Server=db;User Id=sa;Password=mango(${word});Encrypt=true");`],
    ['a.js', `const password = (getenv('PASSWORD')) || '${word}';`],
    ['a.js', `const key = ${long}.${long}`],
  ];
  for (const [path, line] of hidden)
    it(`hides: ${line.replaceAll(long, 'KEY').replaceAll(word, 'WORD').trim()}`, () => {
      const { text } = redact(`${line}\n`, { data: isDataFile(path) });
      assert.equal(text.includes(word) || text.includes(long), false, text);
    });
});

describe('a quote without a partner before the value', () => {
  const long = ['q8Zr', 'T2mX', '7bLw', 'P4nK', 'c9Vd'].join('');
  const word = ['Tulip', '99', '!'].join('');
  const dotted = ['Mango', 'marble', '440'].join('.');
  for (const value of [long, word, dotted])
    for (const line of [
      `/* it's */ const password = '${value}';`,
      `const re = /["']/; const password = '${value}';`,
      `const re = /["']/; const password = "${value}";`,
      `s.replace(/'/g, ''); user.password='${value}'; log('x');`,
      `s.split('"'); const quote = /"/; const cfg = { "password": "${value}", "port": 1 };`,
      `<p>It's</p>; const password = '${value}';`,
      `const re = /'/; const cfg = { 'password': '${value}' };`,
      `const re = /\`/; const password = \`${value}\`;`,
      `// it's password=${value}`,
    ])
      it(`hides: ${line.replaceAll(value, value === long ? 'KEY' : value === word ? 'WORD' : 'DOTTED')}`, () => {
        const out = redact(`${line}\n`, { data: false }).text;
        assert.ok(!out.includes(value), out);
      });

  for (const line of [
    `const re = /'/; const url = 'password=' + encode(input) + '&x=' + id;`,
    `const re = /'/; const url = 'password='+encode(input)+'&x='+id;`,
    `/* it's */ const label = 'Password: '; show(label, 'Forgot it?');`,
    `s.replace(/'/g, ''); user.password=execSync(cmd); log('x');`,
    `/* it's */ user.password=req.body.password; log('x');`,
    `/* it's */ const field = 'password'; const kind = 'text';`,
    `/* it's */ if (type === 'password' || type === 'text') run('fast');`,
  ])
    it(`shows: ${line}`, () =>
      assert.equal(redact(`${line}\n`, { data: false }).text, `${line}\n`));
});

describe('code that may be a password', () => {
  const seen = (line: string) =>
    redactFile(`${line}\n`, { data: false }).redactions.map((r) => [r.line, r.code]);

  it('says that a call or a chain of names was hidden', () => {
    assert.deepEqual(seen("/* the users' */ user.password=execSync(cmd); log('x');"), [
      [1, 'call'],
    ]);
    assert.deepEqual(seen("/* the users' */ user.password=req.body.password; log('x');"), [
      [1, 'read'],
    ]);
  });

  it('says nothing about a password with a bracket or a dot', () => {
    const word = ['tulip', '99', 'x'].join('');
    for (const line of [
      `const password = "${word}(mango)";`,
      `connect("Server=db;Password=${word}.mango;Encrypt=true");`,
      `connect("Server=db;Password=9${word};Encrypt=true");`,
    ])
      assert.deepEqual(seen(line), [[1, undefined]], line);
  });
});

describe('lineCount', () => {
  it('counts lines the way an editor numbers them', () => {
    assert.equal(lineCount(''), 0);
    assert.equal(lineCount('a'), 1);
    assert.equal(lineCount('a\n'), 1);
    assert.equal(lineCount('a\nb'), 2);
    assert.equal(lineCount('a\r\nb\r\n'), 2);
  });
});
