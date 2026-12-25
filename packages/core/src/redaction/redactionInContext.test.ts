import type { CanonicalEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { redactEvent } from './redactEvent.ts';
import { createRedactor } from './redactText.ts';

// What stands before, after or around a secret must not bring it out. Every value is made up, and
// the known shapes are put together from parts.
const VALUE = 'q7Rk2mXv9Lp4Wz8T';
const RUN = 'aB3dE6gH9kM2nP5qR8sT1uV4wX7yZ0cF3hJ6';
const NPM = `npm_${RUN}`;
const AWS = `AKIA${'Q7RKZMXVYLP4WZ2T'}`;
const HEX = '3f9a1c7e5b2d8064'.repeat(4);
const JWT = `eyJhbGciOiJIUzI1NiJ9.eyJ${RUN.repeat(8)}.${RUN}`;
const ESC = String.fromCharCode(27);

const redact = (text: string): string => createRedactor().redact(text).text;

function redactHunk(lines: string[]): string {
  const event = {
    kind: 'tool.completed',
    callId: 'call',
    result: { kind: 'fileChanges', changes: [{ path: 'deploy.yml', hunks: [{ lines }] }] },
  } as unknown as CanonicalEvent;
  return JSON.stringify(redactEvent(event, createRedactor()).event);
}

/**
 * How many times longer four times the text takes: about 4 in proportion, 16 for the square. Counts
 * the time of this thread alone, so other work on the machine does not decide.
 */
function growth(unit: string, before = '', behind = ''): number {
  const time = (size: number): number => {
    const text = before + unit.repeat(Math.ceil(size / unit.length)) + behind;
    let least = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 4; i++) {
      const start = process.threadCpuUsage();
      redact(text);
      least = Math.min(least, process.threadCpuUsage(start).user / 1000);
    }
    return least;
  };
  return time(60_000) / Math.max(time(15_000), 2);
}

describe('many parameters in one web address', () => {
  it.each(['&token=', '&TOKEN=a1', '?TOKEN=', '&token=a1b2c3d4e5f6g7h8'])(
    'are read in linear time: %s',
    (unit) => {
      expect(growth(unit)).toBeLessThan(10);
    },
  );

  it('are hidden each on its own', () => {
    expect(redact(`https://a.test/?token=${VALUE}&x=1&API_TOKEN=${VALUE}#top`)).toBe(
      'https://a.test/?token=[SECRET#1]&x=1&API_TOKEN=[SECRET#1]#top',
    );
  });
});

describe('a key without a value and the key after it', () => {
  it.each([
    ['yaml, unquoted', `credentials:\n  client_secret: ${VALUE}`],
    ['yaml, quoted', `credentials:\n  access_token: "${VALUE}"`],
    ['prose', `Here are the credentials:\nclient_secret = ${VALUE}`],
    ['env file, new key word', `DB_PASS=\nAPI_KEY="${VALUE}"`],
    ['env file, encryption key', `ENCRYPTION_KEY=\nSTRIPE_TOKEN="${VALUE}"`],
    ['quoted key', `passphrase:\n  "api_key": "${VALUE}"`],
    ['raw record', JSON.stringify({ out: `credentials:\n  client_secret: ${VALUE}` })],
    ['one address in front of another', `https://https://bob:${VALUE}@a.test`],
  ])('hides the value: %s', (_, text) => {
    expect(redact(text)).not.toContain(VALUE);
  });

  it.each([
    ['env lines', ['+  DB_PASSWORD=', `+  API_KEY="${VALUE}"`]],
    ['yaml secrets', ['+secrets:', `+  access_token: "${VALUE}"`]],
    ['yaml token', [' token:', `+  client_secret: ${VALUE}`]],
    ['headers', ['+x-api-key:', `+Authorization: Bearer ${VALUE}`]],
  ])('hides the value in a file change: %s', (_, lines) => {
    expect(redactHunk(lines)).not.toContain(VALUE);
  });

  it('keeps the name of the next key when it is only a word', () => {
    expect(redact(`credentials:\n  client_secret: ${VALUE}`)).toBe(
      'credentials:\n  client_secret: [SECRET#1]',
    );
  });

  it.each([
    'TOKEN=/{',
    '{TOKEN=',
    'token:"',
    'credentials:\n',
    'T_PASS=T_PASS=',
    'T_PASS=\nA_B=1-A-',
    'T_PASS=\n',
  ])('reads a long run of keys in linear time: %j', (unit) => {
    expect(growth(unit)).toBeLessThan(10);
  });
});

describe('a list of keys without values', () => {
  const lists = [
    'OPENAI_API_KEY=\nANTHROPIC_API_KEY=\nSTRIPE_SECRET_KEY=\nPORT=8080',
    'API_KEY=\n#LOG_LEVEL=debug\n# DB_TOKEN=\nHTTP2_PORT = 8080',
    'API_KEY:\n  SECRET_KEY:\n  LOG_LEVEL: debug',
    'secrets:\n  DB_PASSWORD:\n    external: true\n  API_TOKEN:\n    file: ./token.txt',
    'db_password=\nserver.port2=8080\napi_token=\ndb_name=main',
    'API_KEY=\nMODEL=claude-sonnet-4-5\nAPI_TOKEN=\nAWS_REGION=us-east-1',
    'DB_PASSWORD=\nCACHE_URL=redis://localhost:6379/0\nAPI_TOKEN=\nSINCE=2026-12-24',
  ];

  it.each(lists)('is kept: %j', (text) => {
    expect(redact(text)).toBe(text);
    const change = text.split('\n').map((line) => `+${line}`);
    expect(redactHunk(change)).toContain(JSON.stringify(change));
    expect(redact(change.join('\n'))).toBe(change.join('\n'));
  });

  it('does not bring out a secret whose own key does not name one', () => {
    expect(redact(`API_KEY=\nSESSION_SALT=${VALUE}\nPORT=8080`)).toBe(
      'API_KEY=\nSESSION_SALT=[SECRET#1]\nPORT=8080',
    );
    expect(redact('API_KEY=\nSALT=bEdwdTlPeHQw')).toBe('API_KEY=\nSALT=[SECRET#1]');
  });

  it.each([
    ['WEBHOOK_URL', `https://a.test/hook/${VALUE}`],
    ['CALLBACK', `https://a.test/${VALUE}/done`],
    ['SENTRY_DSN', `https://${HEX.slice(0, 32)}@o1.ingest.sentry.test/42`],
    ['SAS_URL', `https://acct.blob.core.test/c?sv=2024-01-01&sig=${VALUE}%3D`],
    ['DATABASE_URL', 'postgres://bob:hunter@db.test/app'],
    ['KEY_FILE', `/${VALUE}/x`],
    ['MIRROR', `redis:${VALUE}`],
    ['DB_PW', 'Winter2024'],
    ['DB_PW', 'hunterx'],
    ['PASS', 'abc123'],
    ['PIN', '4821'],
    ['HEROKU_KEY', '3f9a1c7e-5b2d-8064-3f9a-1c7e5b2d8064'],
    ['LOGIN', 'Winter2024'],
    ['LOGIN', 'hunter2'],
    ['LOGIN', 'hunter2-Blue42'],
    ['LOGIN', 'correct-horse-battery-staple'],
    ['LOGIN', 'correct.horse.battery.staple'],
    ['LOGIN', 'blue-horse-monkey'],
    ['LOGIN', 'my-dog-has-fleas'],
    ['LOGIN', 'xkqvbzmhtr'],
    ['LOGIN', 'bob:Hunter2@db.test'],
    ['LOGIN', 'bob:4821'],
    ['CODES', 'ABCD-EFGH-IJKL-MNOP'],
    ['CODES', 'AB12-CD34-EF56'],
    ['CODES', '4821-9375-1120'],
  ])('hides what may be a secret and keeps its name: %s=%s', (name, value) => {
    for (const first of ['API_KEY=', '# DB_PASSWORD=', 'x-api-key:'])
      for (const line of ['\n', '\r\n']) {
        const text = redact(`${first}${line}${name}=${value}${line}PORT=8080`);
        expect(text).not.toContain(value);
        expect(text).toContain(`${line}${name}=[`);
        expect(text).toContain(`]${line}PORT=8080`);
      }
    expect(redactHunk(['+AUTH_TOKEN=', `+${name}=${value}`])).not.toContain(value);
  });

  it('knows the name of a password behind the mark of a comment or a change', () => {
    for (const mark of ['#', '+', '-'])
      expect(redact(`API_KEY=\n${mark}PIN=482193`)).toBe(`API_KEY=\n${mark}PIN=[SECRET#1]`);
  });

  it.each([
    'DBPASS',
    'PGPASS',
    'ROOTPW',
    'MYSQLPWD',
    'DB_PSWD',
    'PASSCODE',
    'PIN_CODE',
    'MFA_CODE',
    'WIFI_PSK',
    'DB_PASSWORD_PROD',
    'DB_PASSWORD_TEST',
    'PASSWORD_ADMIN',
    'ADMIN_PASS1',
    'SECRET_KEY_BASE',
    'API_KEY_2',
    'TOKEN_1',
    'PASSWORDS',
    'CREDENTIALS_JSON',
    'db.pass.old',
    'PWD',
  ])('hides even a plain value when its name says that it is one: %s', (name) => {
    for (const value of ['dragonfly', 'blue-horse', '48213377', 'DRAGONFLY']) {
      expect(redact(`API_KEY=\n${name}=${value}\nPORT=8080`)).toBe(
        `API_KEY=\n${name}=[SECRET#1]\nPORT=8080`,
      );
      expect(redactHunk(['+API_KEY=', `+${name}=${value}`])).not.toContain(value);
    }
  });

  it.each([
    'PASSWORD_MIN_LENGTH=12',
    'TOKEN_TTL=3600',
    'JWT_SECRET_NAME=order-service',
    'PASSWORD_FILE=/run/secrets/db',
    'MAX_TOKENS=4096',
    'TOKENIZER=whisper',
    'PWD=/home/bob/app',
    'OLDPWD=/home/bob',
    'COUNTRY_CODE=498211',
    'AUTHOR=bob-miller',
    'BYPASS=localhost',
  ])('keeps a plain value of a name that is only about one: %s', (line) => {
    const text = `API_KEY=\n${line}\nPORT=8080`;
    expect(redact(text)).toBe(text);
  });

  it('hides the address of a second credential', () => {
    expect(redact(`AUTH_TOKEN=\nAPI_KEY=https://a.test/h/${VALUE}`)).toBe(
      'AUTH_TOKEN=\nAPI_KEY=[SECRET#1]',
    );
  });

  it('does not excuse a value by a word on the line before it', () => {
    expect(redact(`commit API_KEY=\nLOGIN=${HEX}`)).not.toContain(HEX);
  });

  it.each([
    'https://example.com/api/v1',
    'https://db1.a.test:8443/',
    'postgres://localhost:5432/app',
    'localhost:5432',
    'smtp.mail.example.com',
    'bob@example.com',
    '127.0.0.1:8080',
    '/var/lib/app/data.json',
    './src/index.ts',
    'claude-3-5-sonnet-20241022',
    'gpt-4o-mini',
    'eu-central-1',
    'europe-west4-a',
    'Europe/Berlin',
    'production',
    'order-service',
    'INFO',
    'true',
    'changeme',
    'your-api-key-here',
    '30s',
    '512MB',
    'v1.24.3',
    '2026-12-24T10:00:00Z',
    '[SECRET#4]',
  ])('keeps a plain value: %s', (value) => {
    const text = `API_KEY=\nSETTING=${value}\nNEXT=1`;
    expect(redact(text)).toBe(text);
    const colored = `API_KEY=\n${ESC}[32mSETTING=${value}${ESC}[0m\nNEXT=1`;
    expect(redact(colored)).toBe(colored);
  });

  it.each([
    VALUE,
    `admin:${VALUE}`,
    'Ab3=xyz9Kq#1',
    'JBSWY3DPEHPK3PXP=',
    'QWxhZGRpbjpvcGVuU2VzYW1l==',
    'hunter2:x',
    'eHZiTjgyRWI=',
    'SxYLAuWRh=PU',
    'KRUGKIDROVUWG2Z=',
  ])('still hides a value on the line after its key: %s', (value) => {
    expect(redact(`DB_PASSWORD=\n${value}\nx`)).toBe('DB_PASSWORD=\n[SECRET#1]\nx');
    expect(redact(`DB_PASSWORD:\n  ${value}`)).toBe('DB_PASSWORD:\n  [SECRET#1]');
  });
});

describe('a word about hashes', () => {
  it.each([
    ['comment', ['+# digest of the build', `+  api_token: "${HEX}"`]],
    ['key', [' commit: main', `+  token: ${HEX}`]],
  ])('does not excuse a token on the line after it: %s', (_, lines) => {
    expect(redactHunk(lines)).not.toContain(HEX);
    expect(redact(lines.join('\n'))).not.toContain(HEX);
  });

  it('excuses a hash on its own line', () => {
    const text = `commit token: ${HEX}`;
    expect(redact(text)).toBe(text);
  });
});

describe('two finds that overlap', () => {
  it.each([
    ['curl -u with a web address', `curl -u https://bob:${JWT}@a.test`],
    ['npmrc', `//r.test/:_auth=password=pypi-AgEIcHlwaS5vcmc${RUN.repeat(20)}`],
    ['line after a mention of a private key', `-----BEGIN PRIVATE KEY-----\n${JWT}`],
  ])('hide all that either of them found: %s', (_, text) => {
    expect(redact(text)).not.toContain(RUN);
  });
});

describe('a terminal color beside a token', () => {
  it.each([
    ['full stop', `Using ${NPM}${ESC}[0m.x`, RUN],
    ['full stop, raw record', `Using ${NPM}\\u001b[0m.x`, RUN],
    ['slash', `x ${NPM}${ESC}[39m/${ESC}[0m`, RUN],
    ['word', `key ${AWS}${ESC}[0mdone`, AWS],
    ['cursor move between columns', `${AWS}${ESC}[5Cus-east-1`, AWS],
    ['before it and after it', `${ESC}[32m${AWS}${ESC}[0mdone`, AWS],
    ['inside it', `key ${AWS.slice(0, 9)}${ESC}[1m${AWS.slice(9)} done`, AWS.slice(9)],
  ])('ends it or belongs to it: %s', (_, text, secret) => {
    expect(redact(text)).not.toContain(secret);
  });
});

it.each([
  ['the reset that tput prints', '\u001b(B\u001b[m'],
  ['a color as a script writes it', '\\033[31m'],
  ['a color as another script writes it', '\\e[1;31m'],
])('a token right after %s is found', (_name, before) => {
  const token = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`;
  expect(createRedactor().redact(`${before}${token}`).text).toBe(`${before}ghp_[GITHUB_TOKEN#1]`);
});

describe('a terminal color after a value', () => {
  it.each([
    ['DB_PASSWORD=', 'SECRET'],
    ['DB_PASSWORD: ', 'SECRET'],
    ['//r.test/:_authToken=', 'NPM_TOKEN'],
    ['curl -u bob:', 'PASSWORD'],
  ])('stays and does not change the number of the secret: %s', (before, label) => {
    for (const color of [`${ESC}[0m`, `${ESC}[K`, `${ESC}[0m${ESC}[1m`])
      expect(redact(`${before}${VALUE}${color} x\n${before}${VALUE}`)).toBe(
        `${before}[${label}#1]${color} x\n${before}[${label}#1]`,
      );
  });

  it('stays before a value and goes with it inside one', () => {
    const before = '//r.test/:_authToken=';
    expect(redact(`${before}${ESC}[32m${VALUE}${ESC}[0m`)).toBe(
      `${before}${ESC}[32m[NPM_TOKEN#1]${ESC}[0m`,
    );
    const parted = `${VALUE.slice(0, 9)}${ESC}[1m${VALUE.slice(9)}`;
    expect(redact(`DB_PASSWORD=${parted}\nDB_PASSWORD=${VALUE}`)).toBe(
      'DB_PASSWORD=[SECRET#1]\nDB_PASSWORD=[SECRET#1]',
    );
  });
});

describe('a color that a command in a record writes', () => {
  it.each(['\\x1b', '\\u001b', '\\\\x1b'])(
    'stays whole, so that the record is still JSON: %s',
    (start) => {
      for (const [before, after] of [
        ['token: "', '"'],
        ["DB_PASSWORD='", "'"],
        ['Authorization: "', '"'],
        ['DB_PASSWORD=', ''],
      ]) {
        const command = `printf ${before}${VALUE}${start}[0m${after}`;
        const record = redact(JSON.stringify({ command }));
        const label = before?.startsWith('Auth') ? 'BEARER_TOKEN' : 'SECRET';
        expect(JSON.parse(record).command).toBe(command.replace(VALUE, `[${label}#1]`));
        const inner = JSON.stringify({ command });
        const outer = JSON.parse(redact(JSON.stringify({ out: inner })));
        expect(outer.out).not.toContain(VALUE);
        expect(() => JSON.parse(outer.out)).not.toThrow();
      }
    },
  );

  it('does not change the number of the secret', () => {
    const colored = JSON.stringify({ command: `printf 'token: "${VALUE}\\x1b[0m"'` });
    expect(redact(`${colored}\ntoken: "${VALUE}"`)).not.toContain('SECRET#2');
  });
});

describe('a terminal color beside what is no secret', () => {
  // biome-ignore-start lint/suspicious/noTemplateCurlyInString: the text of a template is the subject.
  it.each([
    ['DB_PASSWORD=', 'changeme', ''],
    ['DB_PASSWORD=', 'undefined', ''],
    ['DB_PASSWORD=', 'process.env.X', ''],
    ['GOOGLE_APPLICATION_CREDENTIALS=', 'key.json', ''],
    ['DB_PASSWORD="', 'null', '"'],
    ['DB_PASSWORD="', '${SECRET}', '"'],
    ['https://username:', 'password', '@proxy.test'],
    ['https://a.test/?API_TOKEN=', 'required', '&x'],
    ['DB_PASSWORD=', '[SECRET#7]', ''],
    ['password: "', '[SECRET#7]', '"'],
    ['Authorization: Bearer "', '[BEARER_TOKEN#7]', '"'],
  ])('leaves it as it is: %s%s%s', (before, word, after) => {
    for (const color of [`${ESC}[0m`, `${ESC}[m`, `${ESC}[K`])
      for (const first of ['', `${ESC}[31m`]) {
        const text = `${before}${first}${word}${color}${after}`;
        expect(redact(text)).toBe(text);
      }
  });
  // biome-ignore-end lint/suspicious/noTemplateCurlyInString: the text of a template is the subject.

  it('keeps every number when a text is redacted again', () => {
    const first = createRedactor();
    const once = [`DB_PASSWORD=${VALUE}${ESC}[0m`, `password: "${VALUE}"`].map(
      (text) => first.redact(text).text,
    );
    expect(once).toEqual([`DB_PASSWORD=[SECRET#1]${ESC}[0m`, 'password: "[SECRET#1]"']);
    const second = createRedactor();
    for (const text of once) second.reserve(text);
    expect(once.map((text) => second.redact(text).text)).toEqual(once);
    expect(second.findingsCount).toBe(0);
  });

  it.each([
    'curl -u bob:[PASSWORD#7] x',
    'mysql -u root -p[PASSWORD#7] app',
    '//r.test/:_authToken=[NPM_TOKEN#7]',
    '//r.test/:_authToken=npm_[NPM_TOKEN#7]',
    `DB_PASSWORD=[SECRET#7]${ESC}[0m.`,
  ])('takes no placeholder of ours for a secret: %s', (text) => {
    expect(redact(text)).toBe(text);
  });

  it('does not take the rest of a secret for the prefix of a placeholder', () => {
    expect(redact(`API_KEY=\nLOGIN=${VALUE}[SECRET#7]`)).not.toContain(VALUE);
    expect(redact('API_KEY=\nDB_PW=[WINTERHORSE]')).not.toContain('WINTER');
    expect(redact(`DB_PASSWORD=${VALUE}[SECRET#7]${ESC}[0m`)).not.toContain(VALUE);
    expect(redact(`token: "${ESC}[32m${VALUE}[SECRET#7]${ESC}[0m"`)).not.toContain(VALUE);
    expect(redact(`//r.test/:_authToken=${VALUE}[SECRET#7]`)).not.toContain(VALUE);
  });

  it.each([
    'WINTERHORSE',
    'QKZTRWMVPLXNBAGH',
    'winter.horse',
    'Winter.Horse',
    'monkey',
    'my-dog-rex',
    `/${VALUE}`,
    `https://a.test/h/${VALUE}`,
  ])('hides a password whatever it looks like: %s', (value) => {
    for (const [before, after] of [
      ['token: "', '"'],
      ["'x-api-key': '", "',"],
    ])
      expect(redact(`${before}${ESC}[32m${value}${ESC}[0m${after}`)).not.toContain(value);
    if (value.includes('/')) return;
    for (const [before, label, after] of [
      ['ADMIN_PASSWORD=', 'SECRET', ' x'],
      ['API_TOKEN: ', 'SECRET', ''],
      ['https://bob:', 'URL_PASSWORD', '@a.test'],
    ])
      expect(redact(`${before}${value}${ESC}[0m${after}`)).toBe(
        `${before}[${label}#1]${ESC}[0m${after}`,
      );
  });

  it('keeps a place where a secret lies', () => {
    for (const place of ['/etc/ssl/app.pem', './key.json', 'https://a.test/docs/token'])
      for (const text of [
        `token: "${ESC}[32m${place}${ESC}[0m"`,
        `KEY_TOKEN=${place}${ESC}[0m`,
        `KEY_TOKEN=/home/bob/Key-${VALUE}.json${ESC}[0m`,
      ])
        expect(redact(text)).toBe(text);
  });

  it('hides an identifier with a color inside it in a header behind a web address', () => {
    const id = `3f9a${ESC}[31m1c7e-5b2d-8064-3f9a-1c7e5b2d8064`;
    expect(redact(`https://a.test?Proxy-Authorization: "Basic ${id}"`)).not.toContain('5b2d');
  });

  it('still hides letters alone where they are a password', () => {
    for (const after of ['', ' x', ',', ';'])
      expect(redact(`DB_PASSWORD=hunterx${ESC}[0m${after}`)).toBe(
        `DB_PASSWORD=[SECRET#1]${ESC}[0m${after}`,
      );
    for (const word of [`hunt${ESC}[1mer`, `hunter${ESC}[0m`, `blue${ESC}[1m.horse`])
      for (const [before, quote] of [
        ['password: "', '"'],
        ['"x-api-key": "', '"'],
        ["Authorization: 'Basic ", "'"],
      ])
        expect(redact(`${before}${word}${quote}`)).toContain('#1]');
  });

  it('still hides a token of the length of a hash with a color inside', () => {
    const text = `commit "api_token": "${HEX.slice(0, 20)}${ESC}[31m${HEX.slice(20, 40)}"`;
    expect(redact(text)).toBe('commit "api_token": "[SECRET#1]"');
  });
});

describe('a line of a file change', () => {
  it('hides a value whose quote closes on a later line', () => {
    expect(redactHunk(['+  password: `hunter2x', '+second line`'])).not.toContain('hunter2x');
  });

  it('counts a secret once that is found in the line and in the change', () => {
    expect(redactHunk([`+A_TOKEN=${VALUE}`, `-A_TOKEN=${VALUE}`, ' x'])).toContain(
      '["+A_TOKEN=[SECRET#1]","-A_TOKEN=[SECRET#1]"," x"]',
    );
    const out = createRedactor().redactLines([`A_TOKEN=${VALUE}`, 'x', `B_TOKEN=${VALUE}`]);
    expect(out.findings).toBe(2);
  });
});

describe('a private key after another first line', () => {
  it('is hidden with all that stands between the two', () => {
    const begin = '-----BEGIN PRIVATE KEY-----';
    const text = `a\n${begin}\nshort: ${VALUE}\n${begin}\n${RUN}\n-----END PRIVATE KEY-----\nb`;
    expect(redact(text)).toBe('a\n[PRIVATE_KEY#1]\nb');
  });
});

describe('a long run before the last line of a private key', () => {
  const end = '-----END PRIVATE KEY-----';

  it.each([' ', ',', '"', '\\', `${ESC}[32m`, `\\${ESC}[0m`, '\\n', '\t"', 'A'])(
    'is read in linear time: %j',
    (unit) => {
      expect(growth(unit, 'x', `x ${end}`)).toBeLessThan(10);
      expect(growth(unit, 'x', `x\n${end}`)).toBeLessThan(10);
    },
  );

  it('does not keep the lines of the key from being found', () => {
    expect(redact(`x: y\n  "${RUN}",  \n${end}`)).toBe('x: y\n  "[PRIVATE_KEY#1]');
    expect(redact(`x: y\\\\n${RUN}\\\\n${end}`)).toBe('x: y\\\\n[PRIVATE_KEY#1]');
  });
});

describe('a private key beside another key or certificate', () => {
  const key =
    '-----BEGIN PRIVATE KEY----- MIIEvQIBAD ANBgkqhkiG 9w0BAQEFAA -----END PRIVATE KEY-----';

  it.each(['CERTIFICATE', 'PUBLIC KEY', 'EC PARAMETERS'])(
    'is hidden after the end of: %s',
    (name) => {
      for (const between of [' ', '', '\n', '\\n', '%20']) {
        const text = `-----END ${name}-----${between}${key}`;
        expect(redact(text)).toBe(`-----END ${name}-----${between}[PRIVATE_KEY#1]`);
        expect(redact(`-----BEGIN ${name}----- MIIB ${text}`)).not.toContain('MIIEvQIBAD');
        expect(redactHunk([`+${text}`])).not.toContain('MIIEvQIBAD');
      }
    },
  );
});

describe('an address with a port', () => {
  it.each([
    // biome-ignore-start lint/suspicious/noTemplateCurlyInString: the text of a template is the subject.
    'http://localhost:${port}/@vite/client',
    'http://localhost:${config.port}/@vite/client',
    // biome-ignore-end lint/suspicious/noTemplateCurlyInString: the text of a template is the subject.
    'http://localhost:$PORT/@vite/client',
    'http://localhost:{port}/@vite/client',
    'http://localhost:%PORT%/@vite/client',
    'http://[::1]:3000/@fs/src/main.ts',
    'http://[2001:db8::1]:3000/@fs/src/main.ts',
    'http://localhost:5173/@fs/src/main.ts',
    'https://host:PORT/path@v1',
    'https://host:SERVER_PORT/path@v1',
  ])('is kept: %s', (text) => {
    expect(redact(text)).toBe(text);
  });

  it.each([
    `https://user:${VALUE}@host`,
    `https://user:${VALUE}@host:3000/@vite/client`,
    `postgres://app:p/${VALUE}@db.test/x`,
    `postgres://app:port${VALUE}/a@db.test/x`,
    `redis://[::1]:${VALUE}@db.test`,
  ])('still hides a password: %s', (text) => {
    expect(redact(text)).not.toContain(VALUE);
  });
});

describe('a password in a command', () => {
  it.each([
    ['Run `mysql -uroot -p', '`, then stop.'],
    ['x=$(mysql -uroot -p', ')'],
    ['mysql -uroot -p', ';ls'],
    ['mysql -uroot -p', '&& ls'],
    ['mysql -uroot -p', '<dump.sql'],
    ['Run mysql -uroot -p', '. Then stop.'],
    ['Run mysql -uroot -p', ', then stop.'],
    ['[mysql -uroot -p', ']'],
    ['curl -u bob:', '|jq .'],
    ['(see `curl -u bob:', '`)'],
    ['curl -u "bob:', '" https://a.test'],
  ])('ends where the word ends: %s...%s', (before, after) => {
    for (const password of ['example', 'exam.ple,1', 'exa]m}ple!'])
      expect(redact(`${before}${password}${after}`)).toBe(`${before}[PASSWORD#1]${after}`);
  });

  it('goes to the quote when it is quoted', () => {
    for (const quote of ['"', "'"])
      expect(redact(`curl -u ${quote}bob:ex;am|p)le,${quote} x`)).toBe(
        `curl -u ${quote}bob:[PASSWORD#1]${quote} x`,
      );
  });

  it('leaves the text around a token of npm', () => {
    expect(redact(`(//r.test/:_authToken=${VALUE}).`)).toBe(
      '(//r.test/:_authToken=[NPM_TOKEN#1]).',
    );
    expect(redact(`//r.test/:_password=${VALUE}==`)).toBe('//r.test/:_password=[NPM_TOKEN#1]');
    expect(redact(`//r.test/:_password=a&b;${VALUE}`)).toBe('//r.test/:_password=[NPM_TOKEN#1]');
    const twice = '(//r.test/:_authToken=npm_[NPM_TOKEN#7]).';
    expect(redact(twice)).toBe(twice);
  });

  it.each(['mysql -p,', 'mysql -p]a', 'curl -u b:],', 'curl -u "b:', '//r/:_auth=)'])(
    'is read in linear time: %j',
    (unit) => {
      expect(growth(unit)).toBeLessThan(10);
      expect(growth(unit.slice(-1), unit)).toBeLessThan(10);
    },
  );
});

describe('the ports of a container', () => {
  it.each([
    'docker run --name mysql -p3306:3306 mysql:8',
    'docker run --name mysql -p127.0.0.1:3306:3306/tcp mysql:8',
    'docker run --name mysql -p33060-33062:3306 mysql:8',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a variable of the shell is the subject.
    'docker run --name mysql -p3306:${PORT} mysql:8',
    '`docker run --name mysql -p3306:3306`.',
    'docker run --name mysql -p3306:3306.',
    'x=$(docker run --name mysql -p3306:3306)',
    'docker run --name mysql -p3306:3306; docker ps',
    'docker run --name mysql -p3306:3306, then stop',
  ])('are kept: %s', (text) => {
    expect(redact(text)).toBe(text);
  });

  it.each([VALUE, '3306:3306x', '33063306'])('are not a password: %s', (password) => {
    expect(redact(`mysql -u root -p${password} app`)).toBe('mysql -u root -p[PASSWORD#1] app');
  });
});

describe('the option of another program beside the word mysql', () => {
  it.each([
    'find /etc/mysql -type f -print',
    'find . -path ./mysql -prune -o -name a -print0',
    'x=$(find /var/lib/mysql -perm 600 -print)',
  ])('is kept: %s', (text) => {
    expect(redact(text)).toBe(text);
  });

  it.each(['printer9', 'pathfinder', 'rint-9xK'])('is not a password: %s', (password) => {
    expect(redact(`mysql -u root -p${password} app`)).toBe('mysql -u root -p[PASSWORD#1] app');
  });
});

describe('the secret id of a Vault role', () => {
  const id = '912b974e-bc88-451d-a7f2-a18b126a89db';
  it.each(['VAULT_SECRET_ID', 'APPROLE_SECRET_ID', 'secret_id'])(
    'is hidden behind an empty key: %s',
    (name) => {
      expect(redact(`VAULT_TOKEN=\n${name}=${id}`)).not.toContain(id.slice(0, 8));
    },
  );

  it('leaves another id as it is', () => {
    const text = `VAULT_TOKEN=\nVAULT_ROLE_ID=${id}`;
    expect(redact(text)).toBe(text);
  });

  const low = '4b1f4d1b-44bf-4b1d-bf41-d14b1f4b4d1f';
  it.each([
    `secret_id=${id}`,
    `export VAULT_SECRET_ID=${id}`,
    `{"role_id":"r1","secret_id":"${id}"}`,
    `{\\"secret_id\\":\\"${id}\\"}`,
    `vault write auth/approle/login role_id=ci secret_id=${id}`,
    `password=${id}`,
    `password: ${id}`,
    `spring.datasource.password=${id}`,
    `client_secret=${id}`,
    `curl -d "client_id=web&client_secret=${id}&scope=all" https://a.test/token`,
    `clientSecret: '${id}'`,
    `secret_id=${low}`,
  ])('is hidden, like a password that is one: %s', (text) => {
    const out = redact(text);
    expect(out).toContain('#1]');
    expect(out).not.toContain(id.slice(9));
    expect(out).not.toContain(low.slice(9));
  });

  it.each([
    `role_id=${id}`,
    `client_id=${id}`,
    `secret_id_accessor=${id}`,
    `password_id: ${id}`,
    `token_request: ${id}`,
    `const passwordResetId = "${id}"`,
    `secret_id=00000000-0000-0000-0000-000000000000`,
  ])('is not what stands behind another key: %s', (text) => {
    expect(redact(text)).toBe(text);
  });
});

describe('a full stop after a token', () => {
  it.each([`Using ${NPM}.`, `Using ${NPM}. Then`, `Using ${NPM}...`, `Is it ${JWT}.\nYes`])(
    'ends the sentence and not the hiding: %s',
    (text) => {
      expect(redact(text)).not.toContain(RUN);
    },
  );

  it('belongs to a longer name when more of it follows', () => {
    expect(redact(`${NPM}.more`)).toBe(`${NPM}.more`);
  });
});

describe('a Vault token', () => {
  it('is hidden however long it is', () => {
    expect(redact(`Use ${'hvs'}.${RUN.repeat(12)} please`)).not.toContain(RUN);
  });
});

describe('known forms in many surroundings', () => {
  const forms = [
    [`DB_PASSWORD=${VALUE}`, VALUE],
    [`"api_key": "${VALUE}"`, VALUE],
    [`client_secret: ${VALUE}`, VALUE],
    [`Authorization: Bearer ${VALUE}`, VALUE],
    [`token = "${HEX}"`, HEX],
    [`https://bob:${VALUE}@a.test/x`, VALUE],
    [NPM, RUN],
    [AWS, AWS],
    [JWT, RUN],
  ] as const;
  const before = [
    'password:',
    'credentials:',
    'DB_PASS=',
    'x-api-key:',
    'commit digest',
    '-----BEGIN PRIVATE KEY-----',
    '-----END CERTIFICATE-----',
    'const text = `',
    "it's",
    'https://a.test/?token=',
    `${ESC}[32m`,
  ];
  const after = ['', '.', ` ${ESC}[0m`, '`', '"', '-----END PRIVATE KEY-----', 'secret:'];

  it('are hidden on the line after and before anything, as text and as a file change', () => {
    for (const [form, secret] of forms)
      for (const first of before)
        for (const last of after) {
          const lines = [first, form, last];
          expect(redact(lines.join('\n')), lines.join('\n')).not.toContain(secret);
          const change = lines.map((line) => `+${line}`);
          expect(redactHunk(change), change.join('\n')).not.toContain(secret);
          const raw = JSON.stringify({ out: lines.join('\n') });
          expect(redact(raw), raw).not.toContain(secret);
        }
  });
});
