import { runInThisContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { createRedactor, redactAlways } from './redactText.ts';
import { isCredentialDumpCommand, isSensitivePath } from './sensitivePaths.ts';

/** Runs `work` with a deadline that stops it, so a pattern that never finishes fails its test. */
function within<T>(ms: number, work: () => T): T {
  const scope = globalThis as { boundedWork?: () => T };
  scope.boundedWork = work;
  try {
    return runInThisContext('boundedWork()', { timeout: ms }) as T;
  } finally {
    delete scope.boundedWork;
  }
}

describe('redactor', () => {
  it('redacts vendor tokens keeping a type-identifying prefix and consistent numbering', () => {
    const r = createRedactor();
    const ghp = `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`;
    const out = r.redact(`export GITHUB_TOKEN=${ghp}\ncurl -H "Authorization: Bearer ${ghp}"`);
    expect(out.text).not.toContain(ghp);
    expect(out.text).toContain('ghp_[GITHUB_TOKEN#1]');
    expect(out.text.match(/GITHUB_TOKEN#1/g)?.length).toBe(2);
    expect(out.text).not.toMatch(/a1B2c3D4/);
    expect(out.findings).toHaveLength(2);
    // Same secret later → same number; different secret → new number.
    const again = r.redact(`token ${ghp} and AKIAIOSFODNN7EXAMPLE`);
    expect(again.text).toContain('[GITHUB_TOKEN#1]');
    expect(again.text).toContain('AKIA[AWS_KEY#2]');
  });

  it('treats hex hashes as secrets when a credential keyword names them', () => {
    const r = createRedactor();
    const hex = 'e6b5c0f2f7fcb9de1aa2de57bf3fe03149d9582a8979d34aeb69ac184740ddbe';
    expect(r.redact(`Authorization: Bearer ${hex}`).text).toBe(
      'Authorization: Bearer [BEARER_TOKEN#1]',
    );
    expect(r.redact(`token=${hex}`).text).toBe('token=[SECRET#2]');
    // ...but a commit hash stays readable.
    expect(r.redact(`commit sha: ${hex.slice(0, 40)}`).findings).toHaveLength(0);
    // Generic secrets reveal nothing of the value.
    expect(r.redact('DB_PASSWORD=Xk9#mQ2v!Lp8Rt4wZa').text).toBe('DB_PASSWORD=[SECRET#3]');
  });

  it('redacts anthropic/openai/slack/stripe/jwt/private key/url passwords', () => {
    const r = createRedactor();
    const anth = `sk-ant-api03-${'x'.repeat(93)}AA`;
    const stripe = `sk_${'live'}_${'s'.repeat(24)}`;
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const pk = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nABC\n-----END RSA PRIVATE KEY-----';
    const text = `${anth} ${stripe} xoxb-123456789012-abcdefghijkl ${jwt}\n${pk}\npostgres://user:hunter2pass@localhost/db`;
    const out = r.redact(text);
    expect(out.text).toContain('[ANTHROPIC_KEY#');
    expect(out.text).toContain('[STRIPE_KEY#');
    expect(out.text).toContain('[SLACK_TOKEN#');
    expect(out.text).toContain('[JWT#');
    expect(out.text).toContain('[PRIVATE_KEY#');
    expect(out.text).toContain('[URL_PASSWORD#');
    expect(out.text).not.toContain('hunter2pass');
    expect(out.text).not.toContain('MIIEow');
  });

  it('applies the generic keyword rule conservatively', () => {
    const r = createRedactor();
    expect(r.redact('DATABASE_PASSWORD=Xk9#mQ2v!Lp8Rt4wZa').text).toContain('[SECRET#');
    // Placeholders, words, paths, versions, hashes are not secrets.
    for (const s of [
      'API_KEY=your-api-key',
      'password = changeme',
      'SECRET_PATH=/usr/local/bin',
      'token: 1.2.3',
      'secret=deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      'const tokenizer = createTokenizer',
    ]) {
      expect(r.redact(s).findings).toHaveLength(0);
    }
  });

  it('leaves ordinary code and output untouched', () => {
    const r = createRedactor();
    const code =
      'export function add(a: number, b: number) { return a + b; }\n// see https://example.com/docs\nconst id = "550e8400-e29b-41d4-a716-446655440000";';
    expect(r.redact(code).text).toBe(code);
  });
});

describe('sensitive paths', () => {
  it('flags credential files and env dumps', () => {
    expect(isSensitivePath('/repo/.env')).toBe(true);
    expect(isSensitivePath('/repo/.env.local')).toBe(true);
    expect(isSensitivePath('/Users/x/.ssh/id_ed25519')).toBe(true);
    expect(isSensitivePath('/repo/certs/server.pem')).toBe(true);
    expect(isSensitivePath('/repo/src/env.ts')).toBe(false);
    expect(isSensitivePath('/repo/README.md')).toBe(false);
    expect(isCredentialDumpCommand('env | sort')).toBe(true);
    expect(isCredentialDumpCommand('env -0')).toBe(true);
    expect(isCredentialDumpCommand('env CUSTOM_FLAG=value')).toBe(true);
    expect(isCredentialDumpCommand('env CUSTOM_FLAG=value pnpm test')).toBe(false);
    expect(isCredentialDumpCommand('/usr/bin/printenv CUSTOM_TOKEN')).toBe(true);
    expect(isCredentialDumpCommand("sed -n '1p' '.env.local'")).toBe(true);
    expect(isCredentialDumpCommand("awk '{ print $1 }' ~/.npmrc")).toBe(true);
    expect(isCredentialDumpCommand('cat .env')).toBe(true);
    expect(isCredentialDumpCommand('echo cat .env')).toBe(false);
    expect(isCredentialDumpCommand('cat README.md')).toBe(false);
  });
});

/**
 * The terminator used to be a list of characters a secret was expected to be followed by. URL
 * query delimiters must terminate the match too.
 */
describe('token terminators', () => {
  const JWT =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

  it('redacts a token wherever it ends, not only where it was expected to', () => {
    const r = createRedactor();
    for (const text of [
      `https://x.test/cb?id_token=${JWT}&redirect=/home`,
      `https://x.test/#access_token=${JWT}#done`,
      `token: ${JWT}`,
      `"${JWT}"`,
      `<code>${JWT}</code>`,
    ]) {
      const out = r.redact(text);
      expect(out.findings.map((f) => f.ruleId)).toContain('jwt');
      expect(out.text).not.toContain('SflKxwRJ');
    }
  });

  it('still refuses to match a prefix of a longer token', () => {
    // The enumeration existed to stop that, and closing it by construction has to keep it.
    const r = createRedactor();
    const out = r.redact(`AIza${'b'.repeat(35)}${'c'.repeat(20)}`);
    expect(out.findings).toHaveLength(0);
  });

  it('leaves ordinary text alone', () => {
    const r = createRedactor();
    for (const text of [
      'commit 8bcac7903021d90e8bcac7903021d90e8bcac790',
      '/usr/local/lib/node_modules/whatever/index.js',
      'the quick brown fox jumped over it',
    ])
      expect(createRedactor().redact(text).findings).toHaveLength(0);
    expect(r).toBeDefined();
  });
});

/**
 * Agent transcripts and tool output are often JSON, YAML, HTTP, or environment files. The key rules
 * used to need the separator right after the key, so the closing quote of a JSON key hid every one.
 */
describe('credentials in structured text', () => {
  const redact = (text: string) => createRedactor().redact(text).text;

  it('redacts JSON values after quoted keys, and the document still parses', () => {
    for (const [text, expected] of [
      ['{"Authorization":"Bearer abc123"}', '{"Authorization":"Bearer [BEARER_TOKEN#1]"}'],
      ['{"api_key": "sk-abc123def456ghi789"}', '{"api_key": "[SECRET#1]"}'],
      ['{"password":"hunter2"}', '{"password":"[SECRET#1]"}'],
      ['{"X-Api-Key":"q8Zr2LmP0x"}', '{"X-Api-Key":"[BEARER_TOKEN#1]"}'],
      ['{ "client_secret" : "GOCSPX-4bX9qL2m" }', '{ "client_secret" : "[SECRET#1]" }'],
      [
        '{"headers":{"Authorization":["Bearer abc123"]}}',
        '{"headers":{"Authorization":["Bearer [BEARER_TOKEN#1]"]}}',
      ],
      [
        '{"aws_secret_access_key": "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"}',
        '{"aws_secret_access_key": "[AWS_SECRET#1]"}',
      ],
    ] as const) {
      expect(redact(text)).toBe(expected);
      expect(() => JSON.parse(redact(text))).not.toThrow();
    }
  });

  it('replaces a value with escaped quotes whole, so no tail leaks and JSON still parses', () => {
    const text = JSON.stringify({ password: 'hun"ter\\2x', user: 'bob' });
    expect(text).toBe('{"password":"hun\\"ter\\\\2x","user":"bob"}');
    const out = redact(text);
    expect(out).toBe('{"password":"[SECRET#1]","user":"bob"}');
    expect(JSON.parse(out)).toEqual({ password: '[SECRET#1]', user: 'bob' });
  });

  it('reads JSON inside a JSON string, as a raw provider record holds tool output', () => {
    const inner = JSON.stringify({ password: 'hun"ter2x', Authorization: 'Bearer abc123' });
    const record = JSON.stringify({ type: 'tool_result', content: inner });
    const out = redact(record);
    expect(out).not.toContain('hun');
    expect(out).not.toContain('abc123');
    expect(JSON.parse(JSON.parse(out).content)).toEqual({
      password: '[SECRET#1]',
      Authorization: 'Bearer [BEARER_TOKEN#2]',
    });
    // And an environment file read by a tool, one escaped line break in.
    expect(redact(JSON.stringify({ content: 'NODE_ENV=test\nDB_PASSWORD=hunter2\n' }))).toBe(
      '{"content":"NODE_ENV=test\\nDB_PASSWORD=[SECRET#1]\\n"}',
    );
  });

  it('redacts YAML, TOML, Python and PHP forms', () => {
    expect(redact('password: "hunter2"')).toBe('password: "[SECRET#1]"');
    expect(redact("password: 'hunter2'")).toBe("password: '[SECRET#1]'");
    expect(redact('  api_key: sk-abc123def456ghi789')).toBe('  api_key: [SECRET#1]');
    expect(redact('services:\n  db:\n    environment:\n      POSTGRES_PASSWORD: hunter2')).toBe(
      'services:\n  db:\n    environment:\n      POSTGRES_PASSWORD: [SECRET#1]',
    );
    expect(redact('password = "hunter2"')).toBe('password = "[SECRET#1]"');
    expect(redact("connect(user='bob', password='hunter2')")).toBe(
      "connect(user='bob', password='[SECRET#1]')",
    );
    expect(redact("config['password'] = 'hunter2'")).toBe("config['password'] = '[SECRET#1]'");
    expect(redact('os.environ["API_KEY"] = "hunter2x"')).toBe(
      'os.environ["API_KEY"] = "[SECRET#1]"',
    );
    expect(redact("'password' => 'hunter2',")).toBe("'password' => '[SECRET#1]',");
  });

  it('redacts HTTP headers in curl commands and logs', () => {
    expect(redact('curl -H "Authorization: Bearer abc123" https://api.test/v1')).toBe(
      'curl -H "Authorization: Bearer [BEARER_TOKEN#1]" https://api.test/v1',
    );
    expect(redact("curl -H 'X-Api-Key: q8Zr2LmP0x' https://api.test/v1")).toBe(
      "curl -H 'X-Api-Key: [BEARER_TOKEN#1]' https://api.test/v1",
    );
    expect(redact('> Authorization: Basic dXNlcjpwYXNz\n> Accept: */*')).toBe(
      '> Authorization: Basic [BEARER_TOKEN#1]\n> Accept: */*',
    );
    expect(redact('Proxy-Authorization: Basic dXNlcjpwYXNzd29yZDE=')).toBe(
      'Proxy-Authorization: Basic [BEARER_TOKEN#1]',
    );
    expect(redact('X-Auth-Token: 7f3k9q2m1z')).toBe('X-Auth-Token: [BEARER_TOKEN#1]');
    expect(redact('PRIVATE-TOKEN: q8Zr2LmP0x')).toBe('PRIVATE-TOKEN: [BEARER_TOKEN#1]');
  });

  it('redacts environment forms', () => {
    expect(redact('DB_PASSWORD=hunter2')).toBe('DB_PASSWORD=[SECRET#1]');
    expect(redact('export API_TOKEN="hunter2"')).toBe('export API_TOKEN="[SECRET#1]"');
    expect(redact('STRIPE_SECRET_KEY=whsec9f8e7d6c')).toBe('STRIPE_SECRET_KEY=[SECRET#1]');
    expect(redact('GITHUB_TOKEN=q8Zr2LmP0x pnpm release')).toBe(
      'GITHUB_TOKEN=[SECRET#1] pnpm release',
    );
  });

  it('reads a setting that a person typed after `!`, in the record and in the request', () => {
    const typed = 'export DB_PASS=mango-river-lamp';
    const record = JSON.stringify({ content: `<bash-input>${typed}</bash-input>` });
    expect(redact(record)).toBe('{"content":"<bash-input>export DB_PASS=[SECRET#1]</bash-input>"}');
    expect(redact(`! ${typed}`)).toBe('! export DB_PASS=[SECRET#1]');
    expect(redact(`That is it! ${typed}`)).toContain('mango');
  });

  it('gives a repeated secret one placeholder whatever form it is written in', () => {
    const r = createRedactor();
    const nested = JSON.stringify({ content: JSON.stringify({ password: 'hun"ter2x' }) });
    const out = [
      '{"password":"hun\\"ter2x"}',
      'PASSWORD="hun\\"ter2x"',
      nested,
      '{"Authorization":"Bearer abc123"}',
      'curl -H "Authorization: Bearer abc123"',
      '{"password":"another1"}',
    ].map((text) => r.redact(text).text);
    expect(out[0]).toContain('[SECRET#1]');
    expect(out[1]).toContain('[SECRET#1]');
    expect(out[2]).toContain('[SECRET#1]');
    expect(out[3]).toContain('[BEARER_TOKEN#2]');
    expect(out[4]).toContain('[BEARER_TOKEN#2]');
    expect(out[5]).toContain('[SECRET#3]');
  });

  it('redacts a value whose closing quote was clipped off', () => {
    expect(redact('{"api_key": "sk-abc123def4')).toBe('{"api_key": "[SECRET#1]');
    expect(redact('{"Authorization": "Bearer abc123def')).toBe(
      '{"Authorization": "Bearer [BEARER_TOKEN#1]',
    );
  });

  it('leaves its own placeholders alone, because text that crosses the boundary is redacted twice', () => {
    const once = redact(
      '{"password":"hunter2","token":"ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8","Authorization":"Bearer abc123"} DB_PASSWORD=hunter2',
    );
    expect(createRedactor().redact(once).findings).toHaveLength(0);
    // A placeholder the sync outbox has stripped of its number is still one.
    expect(createRedactor().redact('{"password":"[SECRET]"}').findings).toHaveLength(0);
  });

  it('leaves a private key in JSON to the private key rule, and its id to the generic one', () => {
    const out = redact(
      JSON.stringify({
        private_key_id: '3f9a2c1d8e7b6a5f4c3d2e1f0a9b8c7d6e5f4a3b',
        private_key: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----\n',
      }),
    );
    expect(out).toBe('{"private_key_id":"[SECRET#1]","private_key":"[PRIVATE_KEY#2]\\n"}');
  });

  it('keeps everything the earlier rules caught', () => {
    // A header name after a prefix: the header rule never had a left anchor.
    expect(redact('HTTP_AUTHORIZATION=Bearer 4f8a9c2d7e1b3a6f5c8d')).toBe(
      'HTTP_AUTHORIZATION=Bearer [BEARER_TOKEN#1]',
    );
    expect(redact('X-Authorization: Bearer 4f8a9c2d7e1b3a6f5c8d')).toBe(
      'X-Authorization: Bearer [BEARER_TOKEN#1]',
    );
    // Git's per-command header, unquoted and quoted.
    expect(redact('git -c http.extraheader=Authorization: Bearer tk9f8e7d6c5b4a3f2e fetch')).toBe(
      'git -c http.extraheader=Authorization: Bearer [BEARER_TOKEN#1] fetch',
    );
    expect(redact('git -c http.extraheader="Authorization: Bearer tk9f8e7d6c5b4a3f2e" fetch')).toBe(
      'git -c http.extraheader="Authorization: Bearer [BEARER_TOKEN#1]" fetch',
    );
    expect(redact('{"HTTP_AUTHORIZATION": "Bearer abc123"}')).toBe(
      '{"HTTP_AUTHORIZATION": "Bearer [BEARER_TOKEN#1]"}',
    );
    // A quoted value with whitespace still has its leading run read, at the original bar.
    expect(redact('password: "Xk9mP2vL7qR4wT6y x"')).toBe('password: "[SECRET#1] x"');
    // A template inside a value does not excuse the rest of it.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a template is the input under test.
    expect(redact('password: "a1B2c3D4e5F6g7H8i9J0${x}"')).not.toContain('a1B2c3D4');
    // A camelCase header name, which the unanchored rule always caught.
    expect(redact('requestAuthorization: Bearer Zq8rL0xStagingAB12')).toBe(
      'requestAuthorization: Bearer [BEARER_TOKEN#1]',
    );
    expect(redact('proxyAuthorization=Bearer Zq8rL0xStagingAB12')).toBe(
      'proxyAuthorization=Bearer [BEARER_TOKEN#1]',
    );
  });

  it('reads a value whole whatever punctuation it holds', () => {
    // A double quote inside a single-quoted value is part of it.
    expect(redact(`PGPASSWORD='Zq8r"L0xStagingAB'`)).toBe("PGPASSWORD='[SECRET#1]'");
    expect(redact(`password: 'Zq8rL0x"StagingAB12'`)).toBe("password: '[SECRET#1]'");
    // So is JSON punctuation at its start.
    expect(redact('{"password":":Zq8rL0xStagingAB12"}')).toBe('{"password":"[SECRET#1]"}');
    expect(redact('token: "}Zq8rL0xStagingAB12"')).toBe('token: "[SECRET#1]"');
    // ...but the gap between two strings of a compact JSON array is not a value.
    for (const text of ['["password: ",1234567,false,"x"]', '{"a":["token=",98765,43210,"x"]}'])
      expect(redact(text)).toBe(text);
    // ...but in a raw record, a double quote followed by JSON punctuation ends the string around it.
    const raw = JSON.stringify({ cmd: "login --token='Zq8rL0x", next: 'abc' });
    expect(JSON.parse(redact(raw))).toEqual({ cmd: "login --token='[SECRET#1]", next: 'abc' });
  });

  it('reads an environment value to its end and a long quoted value to its quote', () => {
    expect(redact('DB_PASSWORD=S3cret@2024!x')).toBe('DB_PASSWORD=[SECRET#1]');
    expect(redact('DB_PASSWORD=Zq8r?L0xStaging npm start')).toBe(
      'DB_PASSWORD=[SECRET#1] npm start',
    );
    // ...and no further than the pair it belongs to.
    expect(redact('DB_PASSWORD=Zq8rL0xS,OTHER=1')).toBe('DB_PASSWORD=[SECRET#1],OTHER=1');
    expect(redact('{env: DB_PASSWORD=Zq8rL0xS}')).toBe('{env: DB_PASSWORD=[SECRET#1]}');
    const long = `Zq8rL0x"${'a1B2c3D4'.repeat(600)}`;
    const out = redact(JSON.stringify({ password: long }));
    expect(out).toBe('{"password":"[SECRET#1]"}');
  });

  it('numbers past the placeholders already in the text, and decodes escapes before numbering', () => {
    // The consumer boundary redacts stored text with a fresh redactor.
    expect(redact('{"api_key":"[SECRET#1]"} DB_PASSWORD=Zq8rL0xS')).toBe(
      '{"api_key":"[SECRET#1]"} DB_PASSWORD=[SECRET#2]',
    );
    const r = createRedactor();
    expect(r.redact('{"api_key":"Zq8r\\u004c0xS"}').text).toBe('{"api_key":"[SECRET#1]"}');
    expect(r.redact('{"api_key":"Zq8rL0xS"}').text).toBe('{"api_key":"[SECRET#1]"}');
    expect(r.redact('{"api_key": ["Zq8rL0xS"]}').text).toBe('{"api_key": ["[SECRET#1]"]}');
  });

  it('reserves the numbers of text it will redact later', () => {
    const r = createRedactor();
    expect(r.reserve('no placeholder here')).toBe(0);
    expect(r.reserve('ghp_[GITHUB_TOKEN#2] and [SECRET#4]')).toBe(4);
    expect(r.reserve('[SECRET#3]')).toBe(3);
    expect(r.redact('DB_PASSWORD=Zq8rL0xS').text).toBe('DB_PASSWORD=[SECRET#5]');
    expect(r.findingsCount).toBe(1);
  });

  it('does not reserve a number too large to be one of its own', () => {
    // Past 2^53 a counter stops counting, so two secrets would share a number, and from 1e21 the
    // number prints in exponent form.
    const r = createRedactor();
    expect(r.reserve('[SECRET#99999999999999999999] [SECRET#9007199254740993]')).toBe(0);
    expect(r.reserve('[SECRET#1000000000] [SECRET#1000000001]')).toBe(1_000_000_000);
    const fresh = createRedactor();
    const huge = '[SECRET#99999999999999999999]';
    expect(fresh.redact(`${huge} DB_PASSWORD=Zq8rL0xS`).text).toBe(
      `${huge} DB_PASSWORD=[SECRET#1]`,
    );
    expect(fresh.redact(`${huge} DB_TOKEN=Yp7qK9wR`).text).toBe(`${huge} DB_TOKEN=[SECRET#2]`);
  });

  it('stays linear on input shaped to make a key match backtrack', () => {
    // A header-name boundary that let every `-` or `_` start a match took 558 ms at 16 KB and grew
    // fourfold with each doubling; base64url data has one of those every few characters. Linear
    // time is a few milliseconds here and quadratic several seconds, so the budget sits between.
    // The fastest of a few runs is what counts, because a busy machine can stall any single one.
    const size = 64 * 1024;
    const base64url = Array.from({ length: size }, (_, i) =>
      'aZ09-_xQ'.charAt((i * 7 + (i >> 3)) % 8),
    ).join('');
    for (const text of [
      `${'a-'.repeat(size / 2)} Authorization`,
      `${'a_'.repeat(size / 2)} password`,
      base64url,
      `${base64url} Authorization: Bearer x`,
      `${base64url}-api-key password token`,
    ]) {
      let fastest = Number.POSITIVE_INFINITY;
      for (let attempt = 0; attempt < 5 && fastest >= 50; attempt++) {
        const started = performance.now();
        createRedactor().redact(text);
        fastest = Math.min(fastest, performance.now() - started);
        if (fastest > 1000) break;
      }
      expect(fastest, text.slice(-40)).toBeLessThan(50);
    }
  });

  it('does not take prose, code, or non-secret JSON values for credentials', () => {
    for (const text of [
      // The word in a sentence.
      'Enter your password: it must be at least 8 characters',
      'the password is hunter2',
      'Authorization: required for every call to this endpoint',
      'Use an Authorization: Bearer token for each request',
      // Code that names credentials.
      'const token = getToken(user1)',
      'function getToken() { return cache.token }',
      'password = user.password2',
      'const tokenizer = createTokenizer(options)',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a template is the input under test.
      'headers: { Authorization: `Bearer ${this.token}` }',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a template is the input under test.
      '{"Authorization": "Bearer ${token}"}',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a template is the input under test.
      'GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}',
      '{"Authorization": "Bearer {token}"}',
      'API_TOKEN=$API_TOKEN pnpm release',
      // JSON keys with empty or plainly non-secret values.
      '{"password": ""}',
      '{"password": null, "token": false}',
      '{"password": "Password", "passwordHint": "Must be at least 8 characters"}',
      '{"token": "Use the refresh token here"}',
      '{"max_tokens": 4096, "input_tokens": 1234, "cache_read_input_tokens": 98765}',
      '{"token_type": "Bearer", "secretName": "tls-cert-2024"}',
      '{"password": {"type": "string", "minLength": 8}}',
      '{"password": "********", "api_key": "<your-api-key>", "secret": "REDACTED"}',
      '{"authorization_url": "https://x.test/oauth/authorize"}',
      '{"api_key": "sk-...", "token": "xxxxxxxx"}',
      'password_reset_token_expiry = 3600',
      'MAX_TOKEN=4096',
    ]) {
      expect(createRedactor().redact(text).findings, text).toHaveLength(0);
    }
  });
});

describe('long token-like runs', () => {
  it('reads repeated token prefixes, dotted runs and backslashes without stalling', () => {
    for (const text of [
      'sk-ant-api03-'.repeat(20_000),
      'sk-proj-'.repeat(40_000),
      `${'a.'.repeat(150_000)}://`,
      `-token ${'\\'.repeat(300_000)}`,
    ])
      expect(within(5000, () => createRedactor().redact(text)).findings).toHaveLength(0);
  });

  it('takes a token at the end of a run and refuses one that the run continues past', () => {
    const body = 'aB3dE6gH9jK2mN5pQ8sT';
    const claude = `sk-ant-api03-${body.repeat(4)}AA`;
    const openai = `sk-proj-${body}T3BlbkFJ${body}`;
    for (const secret of [claude, openai, `sk-${body}T3BlbkFJ${body}`]) {
      expect(createRedactor().redact(`use ${secret}, please`).text).not.toContain(body);
      expect(createRedactor().redact(`x-${secret}`).text).not.toContain(body);
    }
    expect(createRedactor().redact(`${claude}.more`).findings).toHaveLength(0);
    expect(createRedactor().redact('postgres://app:pa55word@db/x').text).toBe(
      'postgres://app:[URL_PASSWORD#1]@db/x',
    );
  });
});

describe('the text of a diff', () => {
  it('redacts a setting that follows the mark of an added or removed line', () => {
    const value = 'tr0ub4dor-Kx81';
    for (const mark of ['+', '-', '++', '--']) {
      const diff = `@@ -1 +1 @@\n${mark}DB_PASSWORD=${value}\n`;
      for (const text of [diff, JSON.stringify({ output: diff }), `${mark}DB_PASSWORD=${value}`]) {
        const out = createRedactor().redact(text);
        expect(out.text, text).not.toContain(value);
        expect(out.text, text).toContain(`${mark}DB_PASSWORD=`);
      }
    }
  });

  it('does not take arithmetic or a list for a setting', () => {
    for (const text of ['x+token=1', 'total-secret=2', '- password reset page', '+ token count'])
      expect(createRedactor().redact(text).findings, text).toHaveLength(0);
  });

  it('reads long runs of marks without stalling', () => {
    for (const text of ['+'.repeat(200_000), '\n-'.repeat(100_000), '\n--'.repeat(100_000)])
      expect(within(5000, () => createRedactor().redact(`${text} password`)).findings).toHaveLength(
        0,
      );
  });
});

describe('token shapes', () => {
  const body = 'aB3dE6gH9jK2mN5pQ8sTuV1wX4yZ7cF0';
  const hex = '0123456789abcdef'.repeat(4);
  const digits = '1234567890';
  // Each is built from parts, so this file holds nothing that a scanner takes for a real token.
  const tokens: Record<string, string> = {
    'Claude Code sign-in': `sk-ant-oat01-${body}${body}-${body}AA`,
    'Claude Code refresh': `sk-ant-ort01-${body}${body}`,
    'Claude Code sign-in, cut': `sk-ant-oat01-${body}`,
    OpenRouter: `sk-or-v1-${hex}`,
    DeepSeek: `sk-${hex.slice(0, 32)}`,
    Groq: `gsk_${body}${body.slice(0, 20)}`,
    xAI: `xai-${body}${body}`,
    Replicate: `r8_${body}${body.slice(0, 5)}`,
    Supabase: `sbp_${hex.slice(0, 40)}`,
    Linear: `lin_api_${body}${body.slice(0, 8)}`,
    Shopify: `shpat_${hex.slice(0, 32)}`,
    'Hugging Face': `hf_${body}ab`,
    'Google OAuth secret': `GOCSPX-${body.slice(0, 28)}`,
    'Google access token': `ya29.${body}${body}`,
    'Stripe webhook': `whsec_${body}`,
    'Slack app': `xapp-1-${body}-${digits}`,
    'GitLab runner': `glrt-${body.slice(0, 20)}`,
    'DigitalOcean OAuth': `doo_v1_${hex}`,
    Telegram: `${digits.slice(0, 9)}:AA${body}x`,
    age: `AGE-SECRET-KEY-1${'Q3Z7'.repeat(14)}QZ`,
  };
  for (const [name, token] of Object.entries(tokens))
    it(`redacts a bare ${name} token, alone, in a sentence and in a raw record`, () => {
      for (const text of [
        token,
        `use ${token}, please`,
        JSON.stringify({ out: `a\n${token}\nb` }),
      ]) {
        const out = createRedactor().redact(text);
        expect(out.findings, text).toHaveLength(1);
        expect(out.text).not.toContain(token.slice(-16));
      }
    });

  it('redacts a value that only its place gives away', () => {
    const v = 'Zq7xK2mP9rT4';
    for (const text of [
      `DefaultEndpointsProtocol=https;AccountName=app;AccountKey=${body}${body}==;EndpointSuffix=x`,
      `https://discord.com/api/webhooks/1234567890/${body}${body}`,
      `//registry.npmjs.org/:_authToken=${v}${v}`,
      `curl -u admin:${v} https://x.test`,
      `curl -s -X POST --user "admin:${v}" https://x.test`,
      `mysqldump -h db -u root -p${v} app`,
      `Cookie: theme=dark; session=${v}${v}`,
      `https://x.test/cb?access_token=${v}${v}&next=/home`,
      `redis://:${v}@cache.test:6379`,
      `postgres://app:p@${v}@db.test/x`,
      `postgres://app:p/${v}@db.test/x`,
      `MYSQL_PASS=${v}`,
      `ENCRYPTION_KEY=${v}${v}`,
      `credential = "${v}"`,
      'HEROKU_API_KEY=0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9',
    ]) {
      const out = createRedactor().redact(text);
      expect(out.findings.length, text).toBeGreaterThan(0);
      expect(out.text, text).not.toContain(v);
      expect(out.text, text).not.toContain('4617-8293');
    }
    expect(
      createRedactor().redact(`https://x.test/cb?access_token=${v}${v}&next=/home`).text,
    ).toContain('&next=/home');
  });

  it('hides the password, not the name, when both are the same', () => {
    expect(createRedactor().redact('postgres://k7Wq2z:k7Wq2z@db.test/x').text).toBe(
      'postgres://k7Wq2z:[URL_PASSWORD#1]@db.test/x',
    );
  });

  it('takes letters alone for a secret where no code would stand', () => {
    for (const [text, secret] of [
      ['postgres://app:correcthorse@db.test/x', 'correcthorse'],
      ['Authorization: Bearer kJhGfDsAqWeRtYuIoPzXcV', 'kJhGfDsA'],
      ['DB_PASSWORD=correct-horse-battery\n', 'horse'],
      ['  export DB_PASSWORD=correcthorse', 'horse'],
      ['+DB_PASSWORD=correcthorse', 'horse'],
      [JSON.stringify({ out: 'A=1\nDB_PASSWORD=correcthorse\nB=2' }), 'horse'],
    ] as const)
      expect(createRedactor().redact(text).text, text).not.toContain(secret);
  });

  it('leaves code, examples and plain names alone', () => {
    for (const text of [
      'const API_KEY = getApiKey;',
      'API_KEY=getApiKey()',
      'SECRET_KEY=SOME_OTHER_NAME',
      'SECRET_KEY = settings.SECRET_KEY',
      "const STORAGE_KEY = 'app.explorer.prefs.v2';",
      'DB_PASSWORD=changeme',
      'DB_PASSWORD=your-password-here',
      'postgres://user:password@localhost/db',
      'postgres://postgres:postgres@localhost:5432/test',
      'Authorization: Bearer YOUR_ACCESS_TOKEN',
      'Authorization: Bearer <token>',
      'http://localhost:8080/path/a@b',
      'see https://x.test/a, or mail a:b@x.test',
      'curl -u $USER:$PASS https://x.test',
      'curl https://x.test/user:name',
      'mysql -p -u root',
      'cookie: string;',
      'primary_key=customer_id',
      'the sk-learn and sk-ant-colony packages',
      'class="hf_header" gl-button-group-with-a-long-name',
    ])
      expect(createRedactor().redact(text).text, text).toBe(text);
  });
});

describe('private keys, whole and cut', () => {
  const line = (n: number) =>
    `${n.toString(36)}Ab9+/`.repeat(12).slice(0, 62) + String(n).padStart(2, '0');
  const lines = (n: number) => Array.from({ length: n }, (_, i) => line(i + 10));
  const begin = '-----BEGIN RSA PRIVATE KEY-----';
  const end = '-----END RSA PRIVATE KEY-----';
  const none = (out: string, body: string[]) => {
    for (const l of body) expect(out).not.toContain(l.slice(0, 20));
  };

  it('hides a key of any length, also inside a JSON string', () => {
    const body = lines(100);
    const key = [begin, ...body, 'c2hvcnQ=', end].join('\n');
    for (const text of [
      `before\n${key}\nafter`,
      JSON.stringify({ a: 'before', key, b: 'after' }),
    ]) {
      const out = createRedactor().redact(text);
      expect(out.findings).toHaveLength(1);
      none(out.text, body);
      expect(out.text).toContain('before');
      expect(out.text).toContain('after');
    }
    expect(JSON.parse(createRedactor().redact(JSON.stringify({ key })).text)).toEqual({
      key: '[PRIVATE_KEY#1]',
    });
  });

  it.each<[string, (n: number) => string]>([
    ['cat -n', (n) => `${String(n).padStart(6)}\t`],
    ['grep -rn', (n) => `deploy/certs/server-2.txt:${n}:`],
    ['grep -r', () => 'deploy/certs/server.txt:'],
  ])('hides a long key as %s prints it, whole and cut', (_name, prefix) => {
    const body = lines(100);
    const whole = [begin, ...body, end].map((l, i) => `${prefix(i + 7)}${l}`);
    for (const text of [whole.join('\n'), JSON.stringify(whole.join('\n'))])
      none(createRedactor().redact(text).text, body);
    none(createRedactor().redact(whole.slice(0, 30).join('\n')).text, body);
    none(createRedactor().redact(whole.slice(60).join('\n')).text, body.slice(60));
    const log = [begin, 'was not found', 'in this file'].map((l, i) => `${prefix(i)}${l}`);
    expect(createRedactor().redact(log.join('\n')).text).toBe(log.join('\n'));
  });

  it.each([
    ['grep -n', ''],
    ['grep -rn', 'deploy/certs/server-2.txt'],
  ])('hides the lines around a mark that %s -A or -B prints', (_name, file) => {
    const body = lines(3);
    const of = (sign: string, n: number, text: string) =>
      `${file && `${file}${sign}`}${n}${sign}${text}`;
    const after = [of(':', 2, begin), ...body.map((l, i) => of('-', i + 3, l))];
    const before = [...body.map((l, i) => of('-', i + 3, l)), of(':', 6, end)];
    for (const text of [after, before].map((rows) => rows.join('\n')))
      none(createRedactor().redact(text).text, body);
    const log = [of(':', 2, begin), of('-', 3, 'was not found'), of('-', 4, 'in this file')];
    expect(createRedactor().redact(log.join('\n')).text).toBe(log.join('\n'));
  });

  it('hides what is left of a key when either end was cut off', () => {
    const body = lines(12);
    const mark = '… [900 chars omitted by Salidium] …';
    for (const text of [
      ['log', begin, ...body].join('\n'),
      ['log', begin, 'Proc-Type: 4,ENCRYPTED', 'DEK-Info: AES-128-CBC,00FF', '', ...body].join(
        '\n',
      ),
      [...body, 'c2hvcnQ=', end, 'log'].join('\n'),
      [
        'log',
        begin,
        ...body.slice(0, 6),
        mark,
        body[6]?.slice(50),
        ...body.slice(7),
        end,
        'log',
      ].join('\n'),
      `log ${JSON.stringify([begin, ...body].join('\n'))}`,
    ]) {
      const out = createRedactor().redact(text).text;
      none(out, body);
      expect(out).toContain('log');
      expect(out).not.toContain('c2hvcnQ');
    }
  });

  it('keeps the text around a cut key', () => {
    const body = lines(4);
    const cut = createRedactor().redact([begin, ...body, 'Deploy finished.', 'ok'].join('\n')).text;
    expect(cut).toBe('[PRIVATE_KEY#1]\nDeploy finished.\nok');
    const tail = createRedactor().redact(['Deploy started.', ...body, end].join('\n')).text;
    expect(tail).toBe('Deploy started.\n[PRIVATE_KEY#1]');
  });

  it('leaves a text that only names the lines of a key', () => {
    for (const text of [
      `if (text.includes('${begin}')) return true;`,
      `The file must start with ${begin} and it did not.`,
      `Missing ${end} at the end of the file`,
      `'${begin}',`,
    ])
      expect(createRedactor().redact(text).text).toBe(text);
  });

  it('reads many separate marks without stalling', () => {
    for (const unit of [begin, end, `${begin}\n`, `${end}\n${line(1)}\n`, `${begin}\n${line(1)}\n`])
      within(5000, () => createRedactor().redact(unit.repeat(5000)));
  });
});

describe('Vault tokens of every length', () => {
  it.each(['hvs', 'hvb', 'hvr'])('hides a short %s token and a long one', (kind) => {
    for (const length of [24, 60, 95, 180]) {
      const token = `${kind}.${'Zk3Qp9Lm2Xv7Rt5Wc8Yb'.repeat(10).slice(0, length)}`;
      expect(createRedactor().redact(`Use ${token} please`).text, String(length)).not.toContain(
        token,
      );
    }
  });

  it('keeps names that only look like one', () => {
    for (const text of ['hvs.close()', 'hvs.a-readable-name', 'const x = hvs.token_count_total;'])
      expect(createRedactor().redact(text).text).toBe(text);
  });
});

describe('the links and tokens of Salidium itself', () => {
  const token = '11402c61a2f2f1436be47290655ec5ea58ed6634348bf2de5cddfd28026a27f0';

  it.each([
    `http://127.0.0.1:47822/#token=${token}`,
    `http://127.0.0.1:47822/#/storage&token=${token}`,
    `open http://127.0.0.1:47822/#token=${token}&view=now please`,
    `http://192.168.1.42:47822/#companion=salv_a1b2c3d4e5f6_${token}`,
    `paired: salv_a1b2c3d4e5f6_${token}`,
    `https://app.test/callback#access_token=${token}&state=1`,
  ])('are masked in %s', (text) => {
    const redacted = createRedactor().redact(text).text;
    expect(redacted).not.toContain(token);
    expect(redacted.includes('&view=now please')).toBe(text.includes('&view=now please'));
  });

  it('are masked where a terminal broke the line, when this process knows them', () => {
    const forget = redactAlways(token, 'SALIDIUM_TOKEN');
    for (const text of [
      `#key ${token.slice(0, 40)}\n  ${token.slice(40)} now`,
      JSON.stringify(`#key ${token.slice(0, 5)}\r\n${token.slice(5)} now`),
    ]) {
      const redacted = createRedactor().redact(text).text;
      expect(redacted).not.toContain(token.slice(-20));
      expect(redacted).toContain('#key [SALIDIUM_TOKEN#1] now');
    }
    forget();
  });

  describe.each(['salv_', 'salc_', 'salidium_consumer_'])('keys that begin with %s', (prefix) => {
    const key = `${prefix}a1b2c3d4e5f6_${token}`;
    const secretParts = [token.slice(0, 20), token.slice(-20)];

    it.each<[string, string]>([
      ['alone', key],
      ['as the command prints it', `Created "editor".\n\n  ${key}\n\nIt is shown once.`],
      ['in JSON under any name', JSON.stringify({ value: key })],
      ['in JSON inside JSON', JSON.stringify(JSON.stringify({ value: key }))],
      ['after an export', `export NAME=${key}`],
      ['in a sentence', `Use ${key}, then go on.`],
      [
        'in a link inside a link',
        `https://qr.test/?data=http%3A%2F%2F10.0.0.2%3A1%2F%23companion%3D${key}&size=9`,
      ],
      ['behind another word', `my_${key}`],
      ['followed by a line or a dash', `${key}_old ${key}-old`],
      ['in capitals', key.toUpperCase()],
      ['broken by a terminal', `${key.slice(0, 40)}\r\n  ${key.slice(40)}\nadded`],
      ['broken in a raw record', JSON.stringify(`${key.slice(0, 60)}\n${key.slice(60)}\nadded`)],
      ['broken in its id', `${key.slice(0, prefix.length + 5)}\n${key.slice(prefix.length + 5)}`],
      ['cut short', `${key.slice(0, -10)}...`],
    ])('are masked %s', (_, text) => {
      const redacted = createRedactor().redact(text).text;
      expect(redacted).toContain('[SALIDIUM_TOKEN#1]');
      for (const part of secretParts) expect(redacted.toLowerCase()).not.toContain(part);
      expect(redacted.includes('added')).toBe(text.includes('added'));
    });

    it('leave names, ids and the word of a next line', () => {
      for (const text of [
        `const PREFIX = '${prefix}';`,
        `revoke ${prefix}a1b2c3d4e5f6`,
        `${prefix}a1b2c3d4e5f6\ndeadbeef`,
        `/^${prefix}[0-9a-f]{12}_[0-9a-f]{64}$/`,
      ])
        expect(createRedactor().redact(text).text).toBe(text);
    });

    it('are found in linear time', () => {
      for (const unit of [prefix, `${prefix}a1b2c3d4e5f6_\n`, `${key.slice(0, 40)}\n`])
        within(1_000, () => createRedactor().redact(unit.repeat(256_000 / unit.length)));
    });
  });

  // The upper left part of a drawn code, wide enough to have every kind of row.
  const QR = [
    '                                ',
    '  █▀▀▀▀▀█ ▄▀ █▄▀▄▀▀█ █▀▀▀▀▀█  ',
    '  █ ███ █ ▀█▄ ▀ ▄█▄▀ █ ███ █  ',
    '  █ ▀▀▀ █ █ ▀▄█▀ ▄▀█ █ ▀▀▀ █  ',
    '  ▀▀▀▀▀▀▀ ▀ █ █▄▀ █▀ ▀▀▀▀▀▀▀  ',
    '  ▀█▄ ▀▄▀▀█▄ ▀▀█▄ ▀▄█▀ ▄▀ ▄█  ',
    '  ▄ ▀█▄█▀ ▄▀█ ▄▀ ▀█▄ ▀█ ▀▄▀▄  ',
    '  █▀▀▀▀▀█ ▀▄ █▀▄▀█ ▀ █▄▀ ▀█▄  ',
    '  █ ███ █ █▀▄▀ ▄█▀▄ ▀ ▄▀█ ▀▄  ',
    '  ▀▀▀▀▀▀▀ ▀ ▀▀ ▀  ▀▀ ▀▀ ▀ ▀▀  ',
  ];

  it.each<[string, string]>([
    ['as a terminal shows it', `Scan this:\r\n${QR.join('\r\n')}\r\nThen open it.`],
    ['in a raw record', JSON.stringify({ out: `Scan this:\n${QR.join('\n')}\nThen open it.` })],
    ['with line numbers', QR.map((row, i) => `${i + 1}\t${row}`).join('\n')],
  ])('are masked as a drawn QR code %s', (_, text) => {
    const redacted = createRedactor().redact(text).text;
    expect(redacted).toContain('[QR_CODE#1]');
    expect(redacted).not.toMatch(/[█▀▄]/);
    expect(redacted.includes('Then open it.')).toBe(text.includes('Then open it.'));
  });

  it('are masked in a QR code that comes line by line, and no line is lost', () => {
    const { lines } = createRedactor().redactLines(['before', ...QR, 'after']);
    expect(lines).toHaveLength(QR.length + 2);
    expect(lines.join('\n')).not.toMatch(/[█▀▄]/);
    expect([lines[0], lines.at(-1)]).toEqual(['before', 'after']);
  });

  it('are looked for as a QR code in linear time', () => {
    for (const unit of ['▀', '▀ ', '▀\n', ' \n', '\\'])
      within(1_000, () => createRedactor().redact(`▀${unit.repeat(256_000 / unit.length)}`));
  });

  it('leaves a banner, a bar chart and a progress bar', () => {
    for (const text of [
      '█▀▀ █▀█ █▀▄\n█▄▄ █▄█ █▄▀\n',
      Array.from({ length: 12 }, (_, i) => '█'.repeat(i + 3)).join('\n'),
      Array.from({ length: 12 }, (_, i) => `run ${i} █▀▄ █▄█ 80%`).join('\n'),
    ])
      expect(createRedactor().redact(text).text).toBe(text);
  });

  it('are masked bare once the value is known, and not before or after', () => {
    const text = `sha ${token}, again ${token}`;
    expect(createRedactor().redact(text).text).toBe(text);
    const redactor = createRedactor();
    const forget = redactAlways(token, 'SALIDIUM_TOKEN');
    try {
      expect(redactor.redact(text).text).toBe('sha [SALIDIUM_TOKEN#1], again [SALIDIUM_TOKEN#1]');
      expect(redactor.redact(`{"token":"${token}"}`).text).not.toContain(token);
    } finally {
      forget();
    }
    expect(createRedactor().redact(text).text).toBe(text);
    expect(() => redactAlways('short', 'X')).toThrow();
  });

  it('are read in linear time, and never reach into the next line', () => {
    const next = createRedactor().redact('#token=\n-DB_PASSWORD: c0rrect-Hq72zz').text;
    expect(next).not.toContain('c0rrect-Hq72zz');
    for (const unit of ['#token=', '#token=a#', '?token=a?'])
      within(1_000, () => createRedactor().redact(unit.repeat(256_000 / unit.length)));
  });

  it('leaves anchors, colors and issue numbers alone', () => {
    for (const text of ['docs/guide.md#token-storage', 'see #123', '#fff', 'page#section=2'])
      expect(createRedactor().redact(text).text).toBe(text);
  });
});
