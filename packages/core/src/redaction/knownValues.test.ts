import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type { CanonicalEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { withinSteps } from '../shell/readingSteps.ts';
import { KnownValues } from './knownValues.ts';
import { redactEvent } from './redactEvent.ts';
import { createRedactor } from './redactText.ts';

/** A value that no rule knows alone. */
const VALUE = 'mango-Wq8821k';

const called = (input: object) =>
  ({ kind: 'tool.called', callId: 'c1', toolName: 'T', title: 'Do it', input }) as object;
const runs = (command: string) => called({ kind: 'command', command });
const completed = (result: object) =>
  ({ kind: 'tool.completed', callId: 'c1', toolName: 'T', isError: false, result }) as object;
const printed = (outputExcerpt: string) =>
  completed({ kind: 'command', exit: { observation: 'unknown' }, outputExcerpt });
const changed = (path: string, ...lines: string[]) =>
  completed({
    kind: 'fileChanges',
    changes: [{ path, change: 'update', hunks: [{ lines }], linesAdded: 1, applied: true }],
  });
const says = (text: string) => ({ kind: 'agent.message', text });
const asks = (prompt: string) => ({ kind: 'turn.started', prompt });

/** What is stored of each entry of a session, in its order. */
function stored(...events: object[]): string[] {
  const redactor = createRedactor(0, new KnownValues());
  let input: never | undefined;
  return events.map((event) => {
    if ('input' in event) input = event.input as never;
    const command = (input as { command?: string } | undefined)?.command;
    const { event: kept } = redactEvent(event as CanonicalEvent, redactor, {
      inputForCall: () => input,
      commandForCall: () => command,
    });
    return JSON.stringify(kept);
  });
}
/** The last entry, when this one says a text after the others. */
const thenSaid = (text: string, ...before: object[]) =>
  (JSON.parse(stored(...before, says(text)).at(-1) ?? '') as { text: string }).text;

describe('a value is known after it', () => {
  it.each<[string, ...object[]]>([
    ['was written into a file of settings', runs(`echo "ROUTE=${VALUE}" >> .env`)],
    ['was written under a name of a variable', runs(`V=${VALUE}; echo "ROUTE=$V" >> .env`)],
    ['was written as the whole file', runs(`printf %s ${VALUE} > .netrc`)],
    ['was written by a script', runs(`python3 -c 'open(".env","w").write("R=${VALUE}\\n")'`)],
    ['was given to a program', runs(`mysql --password=${VALUE} shop`)],
    ['stood in an address', runs(`psql postgres://shop:${VALUE}@db/orders`)],
    ['was printed of a sensitive file', runs('cat .env'), printed(`A=1\nROUTE=${VALUE}\nB=2`)],
    ['was printed with the name of a secret', runs('cat .env'), printed(`password: ${VALUE}`)],
    ['was printed alone', runs('vault kv get -field=password secret/db'), printed(`${VALUE}\n`)],
    ['was printed of an address', runs('cat .env'), printed(`U=redis://:${VALUE}@cache:6379/0`)],
    ['was in a changed line of a sensitive file', changed('.env', `+ROUTE=${VALUE}`)],
    [
      'was given to a tool of another server',
      called({
        kind: 'mcp',
        server: 'files',
        tool: 'write_file',
        pathArgs: ['.env'],
        argsExcerpt: JSON.stringify({ path: '.env', content: `A=1\nROUTE=${VALUE}\n` }),
      }),
    ],
    [
      'was read by a search',
      called({ kind: 'search', query: 'R', path: '.env' }),
      completed({ kind: 'generic', excerpt: `.env:2:ROUTE=${VALUE}` }),
    ],
    ['was typed by the person', asks(`<bash-input>echo ROUTE=${VALUE} &gt;&gt; .env</bash-input>`)],
    [
      'was printed for the person',
      asks(`<bash-input>cat .env</bash-input>\n<bash-stdout>ROUTE=${VALUE}</bash-stdout>`),
    ],
    ['was named in a request', asks(`The password is: password="${VALUE}"`)],
    ['was named at the end of a sentence', asks(`Log in with TOKEN=${VALUE}. Then go on.`)],
    ['was given for the case that none is set', runs(`echo "R=\${KEY:-${VALUE}}" >> .env`)],
    ['was a cookie', runs(`curl -H "Cookie: theme=dark; session=${VALUE}" https://shop.test`)],
    ['was one half of a login', runs(`curl -H "Authorization: Basic ${btoa(`anna:${VALUE}`)}" x`)],
    ['was printed of YAML', runs('cat secrets.yml'), printed(`db:\n  route: ${VALUE}\n`)],
    ['was printed of JSON', runs('cat secrets.json'), printed(`{"db":{"route":"${VALUE}"}}`)],
    ['was in a .netrc', runs('cat ~/.netrc'), printed(`machine a\nlogin b\npassword ${VALUE}`)],
    ['was in one line of a .netrc', runs('cat ~/.netrc'), printed(`login b password ${VALUE}`)],
    [
      'was in the first line of a .pgpass',
      runs('cat ~/.pgpass'),
      printed(`db.test:5432:shop:anna:${VALUE}\n*:*:*:anna:heron-Zt5530p`),
    ],
    ['was printed without its name', runs('cut -d= -f2 .env'), printed(`3000\n${VALUE}\ntrue`)],
    ['was printed with blanks around it', runs('cat .env'), printed(`# don't\r\n  ${VALUE}\r\n`)],
    [
      'was printed in an address without its begin',
      runs('cut -d/ -f3 .env'),
      printed(`shop:${VALUE}@db.test:5432`),
    ],
    ['was printed beside a command', runs('cat .env'), printed(`# curl -u admin:${VALUE} a.test`)],
    ['was made by a command', runs('npm test; ./make | tee .env'), printed(`ok\nA=${VALUE}\nB=1`)],
    [
      'was printed as one half of a login',
      runs('cat .env'),
      printed(`# Authorization: Basic ${btoa(`anna:${VALUE}`)}`),
    ],
  ])('%s', (_, ...before) => {
    expect(stored(...before).join()).not.toContain(VALUE);
    expect(thenSaid(`logged in with ${VALUE}, ok`, ...before)).toMatch(
      /^logged in with \[[A-Z_]+#\d+\], ok$/,
    );
  });

  it.each<[string, ...object[]]>([
    ['3f9a1c77e0b2d446', runs('grep API_KEY .env | cut -d= -f2'), printed('3f9a1c77e0b2d446\n')],
    [
      '3f9a1c77e0b2d4461122aabbccdd9e0f',
      runs('openssl rand -hex 16 | tee -a .env'),
      printed('3f9a1c77e0b2d4461122aabbccdd9e0f\n'),
    ],
    ['mango!Wq#21k', runs(`psql postgres://shop:mango%21Wq%2321k@db/orders`)],
    ['mango!Wq#21k', runs('cat .env'), printed('DB=postgres://shop:mango%21Wq%2321k@db/orders')],
    ['mango!Wq#21k', runs('echo "DB=postgres://shop:mango%21Wq%2321k@db/orders" >> .env')],
    ['Pz81/kLq9w2', runs('cat .env'), printed('# postgres://shop:Pz81/kLq9w2@db/orders')],
    ['short:Kx92', runs('cat ~/.pgpass'), printed('db.test:5432:shop:anna:short\\:Kx92')],
    ['short1A!', runs('cat ~/.netrc'), printed('machine a.test login anna password short1A!')],
    ['rkqTbzmWd4x', runs('cat .env'), printed('ROUTE=rkqTbzmWd4x')],
    ['mango\\21"Wq8x', runs(`export API_PASS='mango\\21"Wq8x'`)],
    ...[
      '/Gw81kLq9w2Tt88Rm5aB',
      '/Gw81kLq9/2Tt88Rm5aB',
      '$Kw81kLq9w2',
      'Jw81=kLq9w2',
      'kLq9w2Tt88+aB=',
    ].flatMap((value): [string, ...object[]][] => [
      [value, runs('cat .env'), printed(`DB_PASSWORD=${value}`)],
      [value, runs(`export DB_PASSWORD='${value}'`)],
    ]),
    ['kX9!pQz2', runs('cat .env'), printed('ROUTE=kX9!pQz2')],
    ['ab7cd2ef9gh4', runs('cat .env'), printed('ROUTE=ab7cd2ef9gh4')],
  ])('that is %s', (value, ...before) => {
    expect(stored(...before).join()).not.toContain(value);
    expect(thenSaid(`logged in with ${value} there`, ...before)).toMatch(
      /^logged in with \[[A-Z_]+#\d+\] there$/,
    );
  });

  it('also in a part of the same entry that comes before', () => {
    const [plan = '', call = '', patch = ''] = stored(
      {
        kind: 'plan.updated',
        items: [
          { id: '1', text: `call it with ${VALUE}`, status: 'pending' },
          { id: '2', text: `write API_KEY=${VALUE}`, status: 'pending' },
        ],
      },
      {
        ...runs(`./try heron-Zt5530p && echo "ROUTE=heron-Zt5530p" >> .env`),
        title: 'Try heron-Zt5530p',
      },
      completed({
        kind: 'fileChanges',
        changes: ['compose.yml', '.env'].map((path) => ({
          path,
          change: 'update',
          hunks: [{ lines: ['+ROUTE=raven-Kx7741m'] }],
          linesAdded: 1,
          applied: true,
        })),
      }),
    );
    expect(plan).toContain('call it with [SECRET#1]');
    expect(call).toContain('Try [SECRET#2]');
    expect(call).not.toContain('Zt5530p');
    expect(patch).toContain('+ROUTE=[SECRET#3]');
  });

  it('also where it stands a second time in the same text', () => {
    const [command = '', said = ''] = stored(
      runs(`echo "ROUTE=${VALUE}" >> .env && ./try ${VALUE}`),
      says(`TOKEN=heron-Zt5530p and then heron-Zt5530p`),
    );
    expect(command).toMatch(/&& \.\/try \[SECRET#\d+\]/);
    expect(said).toMatch(/TOKEN=\[SECRET#(\d+)\] and then \[SECRET#\1\]/);
  });

  it('in changed lines, in names of files and in the text of a failure', () => {
    const texts = stored(
      runs(`echo "ROUTE=${VALUE}" >> .env`),
      changed(`out/${VALUE}.txt`, ' a', `-old ${VALUE}`, `+${VALUE}`),
      called({ kind: 'fileEdit', path: `out/${VALUE}/a.ts` }),
      completed({ kind: 'fileRead', path: `out/${VALUE}` }),
      { kind: 'tool.failed', callId: 'c2', toolName: 'T', cause: 'error', errorExcerpt: VALUE },
      {
        kind: 'file.located',
        files: [
          { path: `/a/${VALUE}`, repository: { root: '/a', path: VALUE } },
          { path: `/b/${VALUE}`, repository: null },
        ],
        shared: { callId: 'c1', paths: [`/a/${VALUE}`] },
      },
    );
    expect(texts.join()).not.toContain(VALUE);
    expect(texts[1]).toContain('"path":"out/[SECRET#1].txt"');
    expect(texts.at(-1)).toContain('"repository":{"root":"/a","path":"[SECRET#1]"}');
    expect(texts[1]).toContain('[" a","-old [SECRET#1]","+[SECRET#1]"]');
  });
});

describe('a password that does not look like one', () => {
  const PASSWORD = 'harbor-9mango-boat';
  const isKnown = (command: string) =>
    !thenSaid(`logged in with ${PASSWORD}, ok`, runs(command)).includes(PASSWORD);

  it.each([
    ['itself', `echo "DB_PASSWORD=${PASSWORD}" >> .env`],
    ['a variable', `P=${PASSWORD}; echo "DB_PASSWORD=$P" >> .env`],
    ['a variable in a text', `P=${PASSWORD}\ncat >> .env <<EOF\nDB_PASSWORD=\${P}\nEOF`],
    ['a function', `put() { echo "DB_PASSWORD=$1" >> .env; }; put ${PASSWORD}`],
    [
      'a function that is told the name',
      `put() { echo "$1=$2" >> .env; }; put DB_PASSWORD ${PASSWORD}`,
    ],
    [
      'a name in Python',
      `python3 -c "p='${PASSWORD}'; open('.env','a').write('DB_PASSWORD=' + p)"`,
    ],
    [
      'a function in Python',
      `python3 - <<'EOF'\ndef put(v):\n    open('.env','a').write("DB_PASSWORD=" + v)\nput("${PASSWORD}")\nEOF`,
    ],
    [
      'a function in JavaScript',
      `node <<'EOF'\nconst put = (v) => fs.appendFileSync('.env', 'DB_PASSWORD=' + v);\nput('${PASSWORD}');\nEOF`,
    ],
  ])('is known after %s carried it into an .env', (_, command) => {
    expect(isKnown(command)).toBe(true);
  });

  it.each([
    ['a variable of another setting', `N=${PASSWORD}; echo "SHOP_THEME=$N" >> .env`],
    ['a function for another setting', `put() { echo "THEME=$1" >> .env; }; put ${PASSWORD}`],
  ])('stays an ordinary word in %s', (_, command) => {
    expect(isKnown(command)).toBe(false);
  });

  it('is no name of a thing that such a function is given too', () => {
    const command = `put() { echo "DB_PASSWORD=$2" >> .env; }; put node20-alpine3 ${PASSWORD}`;
    expect(thenSaid(`node20-alpine3 and ${PASSWORD}`, runs(command))).toBe(
      'node20-alpine3 and [SECRET#1]',
    );
  });
});

describe('a value in quotes that is all of a sensitive file', () => {
  it.each<[string, ...object[]]>([
    ['is written', runs(`echo '"${VALUE}"' > .env.key`)],
    ['is written in the other ones', runs(`echo "'${VALUE}'" > .env.key`)],
    ['is printed', runs('cat .env.key'), printed(`"${VALUE}"\n`)],
    ['is asked for', runs('grep API_KEY .env | cut -d= -f2'), printed(`"${VALUE}"\n`)],
  ])('is the same value without them, when it %s', (_, ...before) => {
    expect(thenSaid(`"${VALUE}" is ${VALUE}`, ...before)).toBe('"[SECRET#1]" is [SECRET#1]');
  });
});

describe('a value is no secret of the rest of a session', () => {
  it.each([
    'ROUTE=production',
    'APP_PASSWORD=postgres',
    'APP_PASSWORD=test1234',
    'APP_PASSWORD=Password1234!',
    'DB_PASSWORD=quietheron',
    'DB_NAME=shop-local1',
    'DB_HOST=db1.prod-A7.example.com',
    'DB_HOST=localhost:5432',
    'DEBUG=true',
    'PORT=38291',
    'ACCOUNT=123456789012',
    'IMAGE=node:20-alpine3.19',
    'VERSION=2.14.0-rc.1',
    'BUILT=2026-12-25T10:20:30Z',
    'COMMIT=3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a',
    'MAIL=anna.B9x@example.com',
    'LOG_FILE=/var/log/App2Go/server9X.log',
    'CONFIG=App2Go.config.json',
    'SITE=https://App2Go.example.com/v2Beta',
    'API_TOKEN=$(openssl rand -hex 16)',
    'API_TOKEN=${OTHER_Token9}',
    'API_TOKEN=your-api-token-here',
    'PROJECT=Shop2Go4U',
    'BRANCH=feature/Login-V2x',
    'RUN=6E0B7C1A-1234-4B5C-8D9E-0A1B2C3D4E5F',
    'TITLE=Shop 2Go Orders4U',
    'COLORS=Red9x,Blue7y,Green5z',
    'FEATURE=checkoutV2Page',
    'APP_NAME=Web3Wallet',
    'APP=K8sPortal',
    'APP=H2OMonitor',
    'DB_COLLATION=utf8mb4_unicode_ci',
    'OLLAMA_MODEL=Qwen2.5-Coder-7B',
    'SCREEN=1920x1080',
    'TEST_USER=qaUser01',
    'STRIPE_PRICE_ID=price_1NqXyZKiwi42Shop',
    'BRANCH=JIRA1234-loginFlow2',
    'DB_NAME=shop2go_dev',
    'TARGET=ES2022Module',
    'S3_BUCKET=shop-prod-7f3a',
    'CACHE_KEY=node_modules-Linux-x64-9c1f2ab3',
    'XCODE_SCHEME=Shop2goTests',
    'JWT_SECRET=config/App2Go-x9.json',
    'JWT_SECRET=jwtRS256.key',
    'JWT_SECRET=keys/jwtRS256.key',
    'JWT_SECRET=shop/dev/Db2Creds',
    'SSH_KEY=id_ed25519_work2X',
    'DB_PASSWORD=/run/secrets/Db2Creds',
    'DB_PASSWORD=$DB_PASSWORD_2X',
    'DB_PASSWORD=$dbPassword2Go',
    'APP=MgmtSrvcCtrl',
    'IMAGE=tools:xfsdmp12',
    'CDN=d3xk9qz2vb7.cloudfront.net',
    'MAIL=xk92bqz1@example.com',
    'BRANCH=feature/Kx92bq1z',
    'SHARDS=Kx92bq1z,Zt81mn3x',
    'FOLDER=/Kx92bq1z',
    'STRIPE_PRICE_ID=price_1NqXyZKx92bQ7',
    'APP_PASSWORD=Shop2Go4U',
    'APP_PASSWORD=Shop-2Go4u',
    'APP_PASSWORD=shop-local1',
    'APP_PASSWORD=myProject-myLocal',
    'TOKEN_ROTATED=2026-12-25T10:20:30Z',
    'JWT_SECRET=App2Go-xK92bq1.json',
    'JWT_SECRET=./Kx92bq1z',
    'JWT_SECRET=https://Kx92bq1z.example.com',
    'APP_TOKEN=[SECRET#1]',
    'APP_TOKEN=[contents suppressed]',
    'DATABASE=postgres://shop2goDev:shop2goDev@localhost/orders',
    'DATABASE=postgres://anna:shop2goDev@localhost/shop2goDev',
  ])('%s', (line) => {
    const value = line.slice(line.indexOf('=') + 1);
    const start = { kind: 'session.started', cwd: '/Users/anna/dev/Shop2Go4U' };
    for (const before of [
      [start, runs(`cat >> .env <<'EOF'\n${line}\nEOF`)],
      [start, runs('cat .env'), printed(`${line}\n`)],
    ])
      expect(thenSaid(`it says ${value} there`, ...before)).toBe(
        thenSaid(`it says ${value} there`, start),
      );
  });

  it.each([
    ['the user', 'POSTGRES_USER=shop2goDev\nPOSTGRES_PASSWORD=shop2goDev'],
    ['the database', 'DATABASE=postgres://anna:shop2goDev@localhost/a\nDB_NAME=shop2goDev'],
  ])('that is %s too', (_, file) => {
    for (const before of [
      [runs(`cat >> .env <<'EOF'\n${file}\nEOF`)],
      [runs('cat .env'), printed(file)],
    ])
      expect(thenSaid('it runs in shop2goDev now', ...before)).toBe('it runs in shop2goDev now');
  });

  it('with the setting behind it', () => {
    const line = `API_TOKEN=${VALUE} KEY=mango-2-long`;
    expect(thenSaid(line, runs(`echo ${line} >> .env`))).toBe(
      'API_TOKEN=[SECRET#1] KEY=mango-2-long',
    );
  });

  it('when it is a commit that a command printed alone', () => {
    const commit = '3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a';
    const before = [runs('git rev-parse HEAD | tee .env'), printed(`${commit}\n`)];
    expect(thenSaid(`it is ${commit}`, ...before)).toBe(`it is ${commit}`);
  });

  it('with the name beside it', () => {
    const before = runs(`perl -pi -e 's/DB_PASSWORD=x/API_TOKEN=${VALUE}/' .env`);
    expect(thenSaid(`put x/API_TOKEN=${VALUE} there`, before)).toMatch(
      /^put x\/API_TOKEN=\[SECRET#\d+\] there$/,
    );
  });

  it('that a rule finds in an address, where it is the name of the project', () => {
    for (const address of ['shop2goDev:shop2goDev@db/a', 'anna:shop2goDev@db/shop2goDev'])
      expect(thenSaid('it runs in shop2goDev now', runs(`psql postgres://${address}`))).toBe(
        'it runs in shop2goDev now',
      );
  });

  it('when it was only withheld because nobody knows the command', () => {
    const redactor = createRedactor(0, new KnownValues());
    const hook = { ...printed(`ROUTE=${VALUE}`), source: { channel: 'hook' } };
    const { event } = redactEvent(hook as unknown as CanonicalEvent, redactor);
    expect(JSON.stringify(event)).not.toContain(VALUE);
    expect(redactor.redact(VALUE).text).toBe(VALUE);
  });
});

describe('a known value', () => {
  const known = new KnownValues();
  known.learn(VALUE);
  const hidden = (text: string) => createRedactor(0, known.copy()).redact(text).text;

  it.each([
    'X',
    '"X"',
    "'X'",
    '`X`',
    '**X**',
    '=X;',
    'a:X@b',
    '/X/',
    '(X)',
    'X.',
    'X, X',
    'X.txt',
    '- X',
    '+X',
    '--key=X',
    '?k=X&b=1',
    '%3DX%26',
    '\\nX\\n',
    'tool -pX',
    '\u001b[32mX\u001b[0m',
    'a%21X%0Ab',
    '{"a":"x\\u0026k=X\\u0026","b":"\\u003cX\\u003e"}',
    '{"a":"{\\"b\\":\\"\\\\nX\\\\n\\"}"}',
    '&lt;X&gt;',
  ])('is hidden in %j', (text) => {
    const out = hidden(text.replaceAll('X', VALUE));
    expect(out).toBe(text.replaceAll('X', '[SECRET#1]'));
  });

  it.each(['aX', 'Xa', 'X1', 'a-X', 'X-b', 'a_X', 'X_1', 'éX'])(
    'is not taken for a part of a longer word: %s',
    (text) => {
      const longer = text.replace('X', VALUE);
      expect(hidden(longer)).toBe(longer);
    },
  );

  it.each<[string, (value: string) => string]>([
    ['JSON', JSON.stringify],
    ['JSON in JSON', (value) => JSON.stringify(JSON.stringify(value))],
    ['JSON of Go', (value) => JSON.stringify(value).replaceAll('&', '\\u0026')],
    ['JSON of PHP', (value) => JSON.stringify(value).replaceAll('/', '\\/')],
    ['an address', encodeURIComponent],
    [
      'an address with small letters',
      (v) => encodeURIComponent(v).replace(/%../g, (s) => s.toLowerCase()),
    ],
    ['an address with every sign', (v) => encodeURIComponent(v).replaceAll('!', '%21')],
    ['an address in JSON', (value) => JSON.stringify(`/a?b=${encodeURIComponent(value)}&c`)],
    ['HTML', (value) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;')],
  ])('is hidden as it is written in %s, under one number', (_, written) => {
    const signs = 'é "Wq88/21k" & \\ more!';
    const all = new KnownValues();
    all.learn(signs);
    const text = `it is ${signs} or ${written(signs)} there`;
    const bare = written('mango').replace('mango', '[SECRET#1]');
    expect(createRedactor(0, all).redact(text).text).toBe(`it is [SECRET#1] or ${bare} there`);
  });

  it('leaves a record that can be read when it stands in one', () => {
    const all = new KnownValues();
    all.learn('a\\"Wq8821k"\\');
    const record = JSON.stringify({ a: JSON.stringify({ b: '\\a\\"Wq8821k"\\\\' }) });
    const { text } = createRedactor(0, all).redact(record);
    expect(JSON.parse(JSON.parse(text).a)).toEqual({ b: '\\[SECRET#1]\\' });
  });

  it('is hidden with the blanks in it', () => {
    const words = 'mango horse Wq8821k';
    const before = runs(`echo "API_KEY=${words}" >> .env`);
    expect(thenSaid(`it is ${words}!`, before)).toBe('it is [SECRET#1]!');
  });

  it('is hidden as a whole when a shorter one begins like it', () => {
    const values = ['mango-Wq8821k', 'mango-Wq8821k.heron9X', 'mango-Wq8821k.heron9X!raven'];
    for (const some of [values, values.toReversed()]) {
      const both = new KnownValues();
      for (const value of some) both.learn(value);
      const { text } = createRedactor(0, both).redact(values.join(' '));
      expect(text).toBe('[SECRET#1] [SECRET#2] [SECRET#3]');
    }
  });

  it('is found wherever it begins, short or long', () => {
    const some = new KnownValues();
    const values = ['Wq8821kX', 'mango-Wq8821k', `heron-Zt55${'aB3x'.repeat(60)}`];
    for (const value of values) some.learn(value);
    for (const value of values)
      for (let n = 0; n < 20; n++)
        for (const end of ['', ' ', ' and more'])
          expect(some.placesIn(`${'x '.repeat(n)}${n % 2 ? ' ' : ''}${value}${end}`)).toEqual([
            expect.objectContaining({ start: 2 * n + (n % 2), secret: value }),
          ]);
  });

  it('keeps the label of the rule that finds it', () => {
    const key = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`;
    const redactor = createRedactor(0, new KnownValues());
    expect(redactor.redact(`GITHUB=${key}`).text).toBe('GITHUB=ghp_[GITHUB_TOKEN#1]');
    expect(redactor.redact(key).text).toBe('ghp_[GITHUB_TOKEN#1]');
  });

  it('is forgotten when some hundred newer ones came, and then not all are known', () => {
    const many = new KnownValues();
    many.isWhole = true;
    const nth = (n: number) => `mango-Wq${n}xK`;
    for (let n = 0; n < 1000; n++) many.learn(nth(n));
    expect(many.placesIn(nth(0))).toEqual([]);
    for (const n of [800, 999]) expect(many.placesIn(nth(n))).toHaveLength(1);
    expect(many.isWhole).toBe(false);
  });

  it('is taught by nobody who works with a copy, which knows all that the session knows', () => {
    const own = new KnownValues();
    own.folder = '/dev/Shop2Go4U';
    own.isWhole = true;
    createRedactor(6, own).redact(`TOKEN=${VALUE}`);
    const copy = own.copy();
    const redactor = createRedactor(0, copy);
    expect(copy.isWhole).toBe(true);
    expect(redactor.redact(`${VALUE}, TOKEN=heron-Zt5530p, TOKEN=Shop2Go4U`).text).toBe(
      '[SECRET#7], TOKEN=[SECRET#8], TOKEN=[SECRET#9]',
    );
    expect(redactor.redact('Shop2Go4U').text).toBe('Shop2Go4U');
    expect(createRedactor(0, own).redact('heron-Zt5530p TOKEN=other-Zt5531p').text).toBe(
      'heron-Zt5530p TOKEN=[SECRET#8]',
    );
  });

  it('is no name of the folder of the session, also after a command that the person typed elsewhere', () => {
    const named = (kind: string, cwd: string) =>
      ({ kind, cwd, source: { provider: 'codex', channel: 'rollout' } }) as object;
    const begun = named('session.started', '/dev/Shop2Go4U');
    const typed = named('session.updated', '/dev/depot');
    const set = runs('export TOKEN=Shop2Go4U');
    expect(thenSaid('In Shop2Go4U.', begun, typed, set)).toBe('In Shop2Go4U.');
    expect(thenSaid('In Shop2Go4U.', set)).toBe('In [SECRET#1].');
  });

  it('does not keep the text in memory that it was found in', () => {
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc') as () => void;
    const used = () => {
      collect();
      return process.memoryUsage().heapUsed / 1e6;
    };
    const many = new KnownValues();
    const before = used();
    for (let n = 0; n < 50; n++)
      many.learnFrom(`${'# a comment of the file\n'.repeat(40_000)}A${n}_TOKEN=mango-Wq${n}xK8812`);
    expect(many.size).toBe(50);
    expect(used() - before).toBeLessThan(20);
  });
});

describe('the number of a placeholder', () => {
  const FILE = `out/${VALUE}/a.ts`;

  it('stays when the session is loaded again, and a new secret gets another one', () => {
    const known = new KnownValues();
    const first = createRedactor(0, known);
    first.redact('TOKEN=heron-Zt5530p');
    first.redact(`TOKEN=${VALUE}`);
    const again = createRedactor(2, known);
    expect(again.redactName(FILE)).toBe('out/[SECRET#2]/a.ts');
    expect(again.redact('TOKEN=raven-Kx7741m').text).toBe('TOKEN=[SECRET#3]');
  });

  it('is taken from what was stored, when the same text is read again after a restart', () => {
    const redactor = createRedactor(5, new KnownValues());
    const fresh = redactor.redact(`TOKEN=${VALUE} TOKEN=heron-Zt5530p`).text;
    expect(fresh).toBe('TOKEN=[SECRET#6] TOKEN=[SECRET#7]');
    expect(redactor.numberAs(fresh, () => undefined)).toBe(false);
    for (const other of [
      'TOKEN=[SECRET#1] TOKEN=[AWS_KEY#2]',
      `[SECRET#3] ${fresh}`,
      // Another value was hidden then, and this one stands open.
      `TOKEN=[SECRET#1] or ${VALUE}, TOKEN=[SECRET#2]`,
    ])
      expect(redactor.numberAs(fresh, () => other)).toBe(false);
    expect(redactor.redactName(FILE)).toBe('out/[SECRET#6]/a.ts');
    expect(redactor.numberAs(fresh, () => 'TOKEN=[SECRET#2] TOKEN=[SECRET#1]')).toBe(true);
    expect(redactor.redactName(FILE)).toBe('out/[SECRET#2]/a.ts');
    expect(redactor.redact('heron-Zt5530p TOKEN=raven-Kx7741m').text).toBe(
      '[SECRET#1] TOKEN=[SECRET#8]',
    );
    // An older version can have given it two. The first one stays.
    const more = redactor.redact(`${VALUE} TOKEN=robin-Jd6402p`).text;
    expect(more).toBe('[SECRET#2] TOKEN=[SECRET#9]');
    expect(redactor.numberAs(more, () => '[SECRET#4] TOKEN=[SECRET#5]')).toBe(true);
    expect(redactor.redact(`${VALUE} robin-Jd6402p`).text).toBe('[SECRET#2] [SECRET#5]');
  });

  it('is taken from each text of an entry that is the same but for its numbers', () => {
    const redactor = createRedactor(5, new KnownValues());
    const prompt = redactor.redact(`TOKEN=heron-Zt5530p here and TOKEN=${VALUE} there`).text;
    const title = redactor.redact(VALUE).text;
    // Of the request only one of the two was known to be a secret when it was stored.
    const stored = {
      prompt: `TOKEN=[SECRET#1] here and TOKEN=${VALUE} there`,
      title: '[SECRET#4]',
    };
    expect(redactor.numberAs({ prompt, title }, () => stored)).toBe(true);
    expect(redactor.redact(`heron-Zt5530p ${VALUE}`).text).toBe('[SECRET#6] [SECRET#4]');
  });

  it('is looked up only for numbers that nobody remembered', () => {
    const redactor = createRedactor(5, new KnownValues());
    const stored = () => expect.fail('nothing to look up');
    expect(redactor.numberAs('nothing here [SECRET#3]', stored)).toBe(false);
    redactor.redact(`TOKEN=${VALUE}`);
    expect(redactor.numberAs('nothing here [SECRET#3]', stored)).toBe(false);
  });

  it('is remembered for some thousand secrets', () => {
    const known = new KnownValues();
    const redactor = createRedactor(0, known);
    const lines = Array.from({ length: 10_100 }, (_, n) => `TOKEN=mango-Wq${n}xK88`);
    redactor.redactLines(lines);
    expect(known.numbers.size).toBe(10_000);
    expect(redactor.redact(lines.at(-1) ?? '').text).toBe('TOKEN=[SECRET#10100]');
  });
});

describe('the time that known values take', () => {
  const seconds = (work: () => unknown): number => {
    let least = Number.POSITIVE_INFINITY;
    for (let n = 0; n < 3; n++) {
      const from = process.cpuUsage();
      work();
      const { user, system } = process.cpuUsage(from);
      least = Math.min(least, (user + system) / 1e6);
    }
    return least;
  };
  const full = new KnownValues();
  for (let n = 0; n < 100; n++)
    for (const value of [
      `mango-Wq${'x'.repeat(n)}9`,
      `${'-'.repeat(20)}aW9x${n}`,
      `${'aW9x.'.repeat(n + 5)}z`,
    ])
      full.learn(value);

  it.each([
    ['ordinary', 'npm run build && src/cart/total.ts(12,4): 3 passed, "sum": 17\n'],
    ['the begin of a value', ' mango-Wq'],
    ['the begins of values in one word', 'mango-Wq'],
    ['the begin of a value at each letter', '-'],
    ['a value that repeats itself', 'aW9x.'],
  ])('grows with the text and no faster: %s', (_, part) => {
    const line = part.repeat(Math.ceil(80 / part.length));
    const reads = (lines: number) => () => {
      const redactor = createRedactor(0, full.copy());
      redactor.redactLines(Array(lines).fill(line));
      redactor.redact(line.repeat(lines));
    };
    expect(seconds(reads(4000))).toBeLessThan(12 * seconds(reads(1000)) + 0.02);
  });

  it('does not grow with the values that were known before', () => {
    const reads = (count: number) => {
      const known = new KnownValues();
      for (let n = 0; n < count; n++) known.learn(`${(n * 7919).toString(36)}-mango-Wq${n}xK`);
      return () =>
        known.placesIn('npm run build && src/cart/total.ts(12,4): 3 passed '.repeat(200_000));
    };
    expect(seconds(reads(40_000))).toBeLessThan(3 * seconds(reads(300)) + 0.02);
  });

  it('does not grow with the length of the values, where each of them could begin', () => {
    const reads = (length: number) => {
      const known = new KnownValues();
      for (let n = 0; n < 300; n++) known.learn(`${'-'.repeat(length)}aW9x${n}`);
      return () => known.placesIn('-'.repeat(5000));
    };
    expect(seconds(reads(900))).toBeLessThan(4 * seconds(reads(90)) + 0.05);
  });

  it('grows no faster where a secret holds a long run of signs', () => {
    const reads = (length: number) => {
      const text = `password="a9W${'.'.repeat(length)}x"`;
      return () => createRedactor(0, new KnownValues()).redact(text);
    };
    expect(seconds(reads(200_000))).toBeLessThan(12 * seconds(reads(50_000)) + 0.05);
  });

  it('counts for the command that is read just then', () => {
    const long = '-'.repeat(5000);
    const reads = () => {
      for (let n = 0; n < 1000; n++) full.placesIn(long);
    };
    expect(() => withinSteps(0, reads)).toThrow('too long');
  });

  it('is bounded for one text, of which what stands behind is not known then', () => {
    const long = `"${'://a:b@'.repeat(20_000)}"`;
    const known = new KnownValues();
    known.learnFrom(`A_TOKEN=${VALUE}\nB_TOKEN=${long}\nC_TOKEN=heron-Zt5530p`);
    expect(known.placesIn(VALUE)).toHaveLength(1);
    expect(known.placesIn('heron-Zt5530p')).toEqual([]);
  });

  it('stops learning once a large withheld file reaches the session cap', () => {
    const lines = Array.from({ length: 10_000 }, (_, i) => `ROUTE_${i}=k9W2xM${i}pQ4zR`);
    const known = new KnownValues();
    known.learnFrom(lines.join('\n'));
    expect(known.learned).toBe(300);
    expect(known.placesIn('k9W2xM9999pQ4zR')).toHaveLength(1);
    expect(known.placesIn('k9W2xM0pQ4zR')).toEqual([]);
  });

  it.each(['A=', '"', "'", '\\n', ')', '\\"A=\\"', '://a:', 'a9W:', 'A:-', 'A1=mango-Wq8821k\n'])(
    'is held for a file that was made to take long: %j',
    (part) => {
      // With a sign at both ends, so that no run of the part reaches one.
      const text = (length: number) => `x${part.repeat(Math.ceil(length / part.length))}x`;
      const [one, four] = [text(20_000), text(80_000)];
      const short = seconds(() => new KnownValues().learnFrom(one));
      expect(seconds(() => new KnownValues().learnFrom(four))).toBeLessThan(12 * short + 0.02);
    },
  );
});
