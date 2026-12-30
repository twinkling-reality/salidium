/**
 * A second set of rows, written without looking at the rules. Secrets are drawn from a repeatable stream, so none stands
 * in this file, and each row looks for any piece of its secret in what is kept.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { isDataFile, redact } from './redact.ts';

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGIT = '23456789';

/** A repeatable stream of numbers from 0 to 1 for a name, so a run and its rerun use the same strings. */
function stream(name: string): () => number {
  let a = 2166136261;
  for (let i = 0; i < name.length; i++) a = Math.imul(a ^ name.charCodeAt(i), 16777619);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function draw(next: () => number, alphabet: string, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[Math.floor(next() * alphabet.length)];
  return out;
}

/** Real words, for a password that is one of them and for a phrase of three. No word is in both lists. */
const ONE_WORD = ['summer', 'orchid', 'marble', 'bamboo', 'canyon', 'violet'];
const PHRASE_WORDS = [
  'winter',
  'garden',
  'copper',
  'harbor',
  'walnut',
  'meadow',
  'falcon',
  'lagoon',
  'pepper',
  'timber',
  'velvet',
  'saddle',
];
const pick = (next: () => number, list: readonly string[]): string =>
  list[Math.floor(next() * list.length)] as string;

/** A made-up word one can say, such as `Bakoru`. Real words would turn up in more than one row. */
function sayable(next: () => number): string {
  let out = '';
  for (let i = 0, n = next() < 0.5 ? 5 : 6; i < n; i++)
    out += draw(next, i % 2 === 0 ? 'bdfghjklmnprstvz' : 'aeiou', 1);
  return (out[0] as string).toUpperCase() + out.slice(1);
}

/** What a row can make its secrets from. Everything it draws is remembered and searched for. */
class Maker {
  readonly made: string[] = [];
  private readonly next: () => number;
  constructor(seed: string) {
    this.next = stream(seed);
  }
  private keep(value: string): string {
    this.made.push(value);
    return value;
  }
  /** Upper case, lower case and digits, with at least one of each. */
  mixed(length = 32): string {
    const n = this.next;
    return this.keep(
      draw(n, UPPER, 1) +
        draw(n, DIGIT, 1) +
        draw(n, LOWER, 1) +
        draw(n, UPPER + LOWER + DIGIT, length - 4) +
        draw(n, DIGIT, 1),
    );
  }
  /** A password as a person types one: a word, four digits and a sign, 11 or 12 characters. Too short and too tidy for a rule that only looks for random text. */
  typed(): string {
    const n = this.next;
    return this.keep(`${sayable(n)}-${draw(n, DIGIT, 4)}${draw(n, '!+', 1)}`);
  }
  word(): string {
    return this.keep(pick(this.next, ONE_WORD));
  }
  phrase(): string {
    return this.keep(Array.from({ length: 3 }, () => pick(this.next, PHRASE_WORDS)).join(' '));
  }
  /** A password with a `#` in the middle, which some file formats take for the start of a comment. */
  hashed(): string {
    const n = this.next;
    return this.keep(`${sayable(n)}#${draw(n, DIGIT, 4)}-${sayable(n)}`);
  }
  letters(length: number): string {
    return this.keep(draw(this.next, UPPER + LOWER, length));
  }
  upper(length: number): string {
    return this.keep(draw(this.next, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', length));
  }
  hex(length: number): string {
    return this.keep(draw(this.next, '0123456789abcdef', length));
  }
  /** Lines of base64, as the body of a key file holds them. */
  body(lines: number, width = 64): string[] {
    return Array.from({ length: lines }, () =>
      this.keep(draw(this.next, UPPER + LOWER + DIGIT, width)),
    );
  }
}

const DASHES = '-'.repeat(5);
const pem = (edge: 'BEGIN' | 'END', what: string): string => `${DASHES}${edge} ${what}${DASHES}`;
const PRIVATE = ['PRIVATE', 'KEY'].join(' ');
const PUBLIC = ['PUBLIC', 'KEY'].join(' ');
const joined = (...parts: string[]): string => parts.join('');

// ---------------------------------------------------------------------------------------------
// The HIDDEN table. Passwords are short ones a person would type, so each way of writing one has to be
// known; keys and tokens are random.

interface HiddenRow {
  name: string;
  path: string;
  file: (m: Maker) => string[];
  /** A kind of file that a snapshot leaves out (`exclude.test.ts`), so only its secrets are looked for here. */
  mayBeLeftOut?: boolean;
}

const HIDDEN: HiddenRow[] = [
  // Declarations with a type between the name and the value.
  {
    name: 'TypeScript constant with a type',
    path: 'src/billing/keys.ts',
    file: (m) => [
      `export const billingApiKey: string = "${m.mixed()}";`,
      'export const BILLING_REGION = "eu-west";',
    ],
  },
  {
    name: 'TypeScript class field with a type',
    path: 'src/mail/mailer.ts',
    file: (m) => [
      'export class Mailer {',
      `  private readonly smtpPassword: string = '${m.typed()}';`,
      "  readonly host = 'smtp.internal';",
      '}',
    ],
  },
  {
    name: 'Rust constant',
    path: 'crates/sync/src/config.rs',
    file: (m) => [
      `pub const SYNC_PASSWORD: &str = "${m.typed()}";`,
      'pub const SYNC_RETRIES: u32 = 4;',
    ],
  },
  {
    name: 'Kotlin property',
    path: 'android/app/PushConfig.kt',
    file: (m) => [
      'object PushConfig {',
      `    val pushApiKey: String = "${m.mixed()}"`,
      '    val retries: Int = 3',
      '}',
    ],
  },
  {
    name: 'Swift constant',
    path: 'ios/App/AnalyticsConfig.swift',
    file: (m) => [
      'enum AnalyticsConfig {',
      `    static let analyticsSecret: String = "${m.mixed()}"`,
      '    static let batchSize: Int = 50',
      '}',
    ],
  },
  {
    name: 'Python annotated setting',
    path: 'worker/settings.py',
    file: (m) => [`WAREHOUSE_PASSWORD: str = "${m.typed()}"`, 'WAREHOUSE_POOL: int = 5'],
  },
  {
    name: 'C# property with an initial value',
    path: 'dotnet/LedgerOptions.cs',
    file: (m) => [
      'public class LedgerOptions',
      '{',
      `    public string LedgerPassword { get; set; } = "${m.typed()}";`,
      '    public int Retries { get; set; } = 3;',
      '}',
    ],
  },
  {
    name: 'Go short declaration (:=)',
    path: 'cmd/ingest/main.go',
    file: (m) => [
      'package main',
      '',
      'func main() {',
      `\tingestPassword := "${m.typed()}"`,
      '\tstart(ingestPassword)',
      '}',
    ],
  },

  // Fallbacks and assignments through another expression.
  {
    name: 'fallback after ??',
    path: 'src/auth/session.ts',
    file: (m) => [
      `export const sessionSecret = process.env.SESSION_SECRET ?? "${m.mixed()}";`,
      'export const SESSION_DAYS = 30;',
    ],
  },
  {
    name: 'typed password after ??',
    path: 'src/auth/operator.ts',
    file: (m) => [
      `export const operatorPassword = process.env.OPERATOR_PASSWORD ?? "${m.typed()}";`,
      'export const OPERATOR_SEATS = 4;',
    ],
  },
  {
    name: 'typed password after ||',
    path: 'src/auth/support.ts',
    file: (m) => [
      `export const supportPassword = process.env.SUPPORT_PASSWORD || '${m.typed()}';`,
      'export const SUPPORT_HOURS = 8;',
    ],
  },
  {
    name: 'Python getenv default',
    path: 'worker/queue.py',
    file: (m) => [
      'import os',
      '',
      `QUEUE_PASSWORD = os.getenv("QUEUE_PASSWORD", "${m.typed()}")`,
      'QUEUE_NAME = "orders"',
    ],
  },
  {
    name: 'Python os.environ entry',
    path: 'scripts/seed_env.py',
    file: (m) => [
      'import os',
      '',
      `os.environ["SEARCH_PASSWORD"] = "${m.typed()}"`,
      'os.environ["SEARCH_HOST"] = "search.internal"',
    ],
  },
  {
    name: 'arrow function that returns it (=>)',
    path: 'src/vault/client.ts',
    file: (m) => [
      `export const getVaultPassword = () => "${m.typed()}";`,
      'export const VAULT_PATH = "kv/app";',
    ],
  },
  {
    name: 'PHP array entry (=>)',
    path: 'config/database.php',
    file: (m) => [
      '<?php',
      'return [',
      "    'host' => 'db.internal',",
      `    'password' => '${m.typed()}',`,
      '];',
    ],
  },
  {
    name: 'Ruby hash entry (=>)',
    path: 'config/storage.rb',
    file: (m) => [
      'STORAGE = {',
      '  :bucket => "uploads",',
      `  :secret_key => "${m.mixed(40)}",`,
      '}',
    ],
  },

  // Setters and other calls.
  {
    name: 'setter call',
    path: 'java/app/DataSourceFactory.java',
    file: (m) => [
      'class DataSourceFactory {',
      '  void configure(DataSource dataSource) {',
      `    dataSource.setPassword("${m.typed()}");`,
      '    dataSource.setPoolSize(10);',
      '  }',
      '}',
    ],
  },
  {
    name: 'header set by a call',
    path: 'src/partners/request.ts',
    file: (m) => [
      'export function partnerRequest(request: Headers): void {',
      `  request.set('X-Api-Key', '${m.mixed()}');`,
      "  request.set('Accept', 'application/json');",
      '}',
    ],
  },
  {
    name: 'second argument of an AWS credentials call',
    path: 'java/app/UploadClient.java',
    file: (m) => [
      'class UploadClient {',
      `  Object credentials = new BasicAWSCredentials("${joined('AK', 'IA')}${m.upper(16)}", "${m.mixed(40)}");`,
      '  int retries = 3;',
      '}',
    ],
  },
  {
    name: 'PHP define()',
    path: 'config/constants.php',
    file: (m) => [
      '<?php',
      "define('DB_HOST', 'db.internal');",
      `define('DB_PASSWORD', '${m.typed()}');`,
    ],
  },

  // Object keys, and values without a digit.
  {
    name: 'object key without quotes',
    path: 'src/webhooks/config.ts',
    file: (m) => [
      'export const webhooks = {',
      `  webhookSecret: '${m.mixed()}',`,
      '  retries: 5,',
      '};',
    ],
  },
  {
    name: 'object key in quotes',
    path: 'src/refunds/config.ts',
    file: (m) => [
      'export const refunds = {',
      `  "refundSecret": "${m.mixed()}",`,
      '  "retries": 5,',
      '};',
    ],
  },
  {
    name: 'password of letters only in code',
    path: 'src/kiosk/login.ts',
    file: (m) => [
      `export const kioskPassword = '${m.letters(16)}';`,
      'export const KIOSK_IDLE_SECONDS = 90;',
    ],
  },
  {
    name: 'short password in code',
    path: 'src/kiosk/admin.ts',
    file: (m) => [
      `export const adminPassword = '${m.mixed(9)}';`,
      'export const ADMIN_IDLE_SECONDS = 60;',
    ],
  },
  {
    name: 'encryption key in hex',
    path: 'src/crypto/keys.ts',
    file: (m) => [
      `export const encryptionKey = '${m.hex(64)}';`,
      "export const CIPHER = 'aes-256-gcm';",
    ],
  },

  // YAML, TOML, INI, .properties.
  {
    name: 'YAML password',
    path: 'deploy/values.yaml',
    file: (m) => ['database:', '  host: db.internal', `  password: ${m.typed()}`, '  pool: 10'],
  },
  {
    name: 'password changed together with the setting below it',
    path: 'deploy/reader.yaml',
    file: (m) => ['reader:', '  host: db.internal', `  password: ${m.typed()}`, '  pool: 12'],
  },
  {
    name: 'YAML password that is a plain word',
    path: 'config/reports.yaml',
    file: (m) => ['db_host: db.internal', `db_password: ${m.word()}`, 'db_pool: 6'],
  },
  {
    name: 'YAML password with a # in it',
    path: 'deploy/mail.yaml',
    file: (m) => ['mail:', '  host: smtp.internal', `  password: ${m.hashed()}`, '  port: 587'],
  },
  {
    name: 'YAML password of three words',
    path: 'deploy/archive.yaml',
    file: (m) => [
      'archive:',
      '  host: archive.internal',
      `  password: ${m.phrase()}`,
      '  days: 30',
    ],
  },
  {
    name: 'YAML routing_key that is a pager service key',
    path: 'config/alerts.yaml',
    file: (m) => ['service: pager', `routing_key: ${m.hex(32)}`, 'severity: critical'],
  },
  {
    name: 'YAML block value',
    path: 'deploy/signing.yaml',
    file: (m) => ['signing_secret: |', ...m.body(2, 40).map((l) => `  ${l}`), 'algorithm: hmac'],
  },
  {
    name: 'YAML inline map',
    path: 'deploy/replica.yaml',
    file: (m) => [`replica: { user: reader, password: ${m.typed()}, pool: 4 }`, 'region: eu-west'],
  },
  {
    name: 'Kubernetes env entry (name on one line, value on the next)',
    path: 'k8s/worker.yaml',
    file: (m) => [
      'kind: Deployment',
      'spec:',
      '  containers:',
      '    - name: worker',
      '      env:',
      '        - name: WORKER_DB_PASSWORD',
      `          value: ${m.typed()}`,
      '        - name: WORKER_THREADS',
      '          value: "4"',
    ],
  },
  {
    name: 'TOML token',
    path: 'config/deploy.toml',
    file: (m) => ['[deploy]', 'region = "eu-west"', `deploy_token = "${m.mixed()}"`],
  },
  {
    name: 'INI setting called pass',
    path: 'config/smtp.ini',
    file: (m) => ['[smtp]', 'host = smtp.internal', `pass = ${m.typed()}`],
  },
  {
    name: '.properties password',
    path: 'config/application.properties',
    file: (m) => ['spring.datasource.username=app', `spring.datasource.password=${m.typed()}`],
  },

  // XML and plist.
  {
    name: 'XML password element',
    path: 'config/settings.xml',
    file: (m) => [
      '<server>',
      '  <username>deploy</username>',
      `  <password>${m.typed()}</password>`,
      '</server>',
    ],
  },
  {
    name: 'XML key and value attributes',
    path: 'dotnet/app.config',
    file: (m) => [
      '<appSettings>',
      `  <add key="LedgerServicePassword" value="${m.typed()}" />`,
      '  <add key="PageSize" value="50" />',
      '</appSettings>',
    ],
  },
  {
    name: 'plist string under its key',
    path: 'ios/App/Info.plist',
    file: (m) => [
      '<dict>',
      '  <key>MapsAPIKey</key>',
      `  <string>${m.mixed()}</string>`,
      '  <key>CFBundleName</key>',
      '  <string>App</string>',
      '</dict>',
    ],
  },

  // Shell, Docker, SQL.
  {
    name: 'shell export',
    path: 'scripts/release.sh',
    file: (m) => ['#!/bin/sh', `export RELEASE_TOKEN=${m.mixed()}`, 'export CHANNEL=stable'],
  },
  {
    name: 'curl -u user:password',
    path: 'scripts/ping.sh',
    file: (m) => ['#!/bin/sh', `curl -u monitor:${m.typed()} https://status.internal/ping`],
  },
  {
    name: '--password on a command line',
    path: 'scripts/restore.sh',
    file: (m) => ['#!/bin/sh', `pgrestore --user app --password ${m.typed()} dump.bin`],
  },
  {
    name: 'Dockerfile ENV with a space',
    path: 'Dockerfile',
    file: (m) => ['FROM node:24', `ENV METRICS_PASSWORD ${m.typed()}`, 'ENV PORT 8080'],
  },
  {
    name: 'Dockerfile ARG',
    path: 'docker/build.Dockerfile',
    file: (m) => ['FROM node:24', `ARG REGISTRY_PASSWORD=${m.typed()}`, 'ARG CHANNEL=stable'],
  },
  {
    name: 'SQL IDENTIFIED BY',
    path: 'db/grants.sql',
    file: (m) => [
      `CREATE USER 'reporting' IDENTIFIED BY '${m.typed()}';`,
      "GRANT SELECT ON shop.* TO 'reporting';",
    ],
  },
  {
    name: 'SQL role with a password',
    path: 'db/roles.sql',
    file: (m) => [
      `CREATE ROLE exporter WITH LOGIN PASSWORD '${m.typed()}';`,
      'GRANT SELECT ON orders TO exporter;',
    ],
  },
  {
    name: 'JSON client secret',
    path: 'config/oauth.json',
    file: (m) => ['{', '  "client_id": "storefront",', `  "client_secret": "${m.mixed()}"`, '}'],
  },

  // Connection strings, basic auth and tokens in transit.
  {
    name: 'ADO connection string',
    path: 'dotnet/Database.cs',
    file: (m) => [
      'class Database',
      '{',
      `    const string ConnectionText = "Server=db.internal;User Id=app;Pwd=${m.typed()};Pooling=true";`,
      '    const int Timeout = 30;',
      '}',
    ],
  },
  {
    name: 'Postgres URL with a password',
    path: 'src/db/url.ts',
    file: (m) => [
      `export const DATABASE_URL = 'postgres://app:${m.typed()}@db.internal:5432/shop';`,
      'export const DB_POOL = 10;',
    ],
  },
  {
    name: 'Redis URL with no user name',
    path: 'src/cache/url.ts',
    file: (m) => [
      `export const REDIS_URL = 'redis://:${m.typed()}@cache.internal:6379/0';`,
      'export const REDIS_DB = 0;',
    ],
  },
  {
    name: 'JDBC URL with a password parameter',
    path: 'java/app/Jdbc.java',
    file: (m) => [
      'class Jdbc {',
      `  static final String JDBC_URL = "jdbc:mysql://db.internal/shop?user=app&password=${m.typed()}";`,
      '}',
    ],
  },
  {
    name: 'basic auth in a web address',
    path: 'src/feeds/source.ts',
    file: (m) => [
      `export const FEED_URL = 'https://feeds:${m.typed()}@feeds.example.com/daily.json';`,
      'export const FEED_HOURS = 24;',
    ],
  },
  {
    name: 'Authorization header, basic',
    path: 'src/feeds/legacy.ts',
    file: (m) => [
      `export const LEGACY_HEADER = 'Basic ${m.mixed(36)}';`,
      'export const LEGACY_RETRIES = 2;',
    ],
  },
  {
    name: 'JWT',
    path: 'src/partners/session.ts',
    file: (m) => [
      `export const PARTNER_SESSION = '${joined('ey', 'JhbGciOiJIUzI1NiJ9')}.${joined('ey', 'J')}${m.mixed(40)}.${m.mixed(43)}';`,
      'export const PARTNER_RETRIES = 2;',
    ],
  },

  // Key files and key blocks.
  {
    name: 'private key block in a source file',
    path: 'src/tls/dev-cert.ts',
    file: (m) => [
      'export const devCertificateKey = `',
      pem('BEGIN', `RSA ${PRIVATE}`),
      ...m.body(4),
      pem('END', `RSA ${PRIVATE}`),
      '`;',
      'export const DEV_CERT_DAYS = 365;',
    ],
  },
  {
    name: 'OpenSSH key block in a note',
    path: 'docs/deploy-notes.md',
    file: (m) => [
      '# Deploy notes',
      '',
      'Deploy with this key:',
      '',
      pem('BEGIN', `OPENSSH ${PRIVATE}`),
      ...m.body(4, 70),
      pem('END', `OPENSSH ${PRIVATE}`),
    ],
  },
  {
    name: 'private key on one line of JSON',
    path: 'config/firebase.json',
    file: (m) => [
      '{',
      '  "type": "service_account",',
      `  "private_key": "${pem('BEGIN', PRIVATE)}\\n${m.body(2).join('\\n')}\\n${pem('END', PRIVATE)}\\n",`,
      '  "project_id": "shop"',
      '}',
    ],
  },
  {
    name: 'key block joined from quoted lines',
    path: 'src/tls/payout-key.ts',
    file: (m) => [
      'export const payoutKey =',
      `  '${pem('BEGIN', PRIVATE)}\\n' +`,
      ...m.body(3).map((l) => `  '${l}\\n' +`),
      `  '${pem('END', PRIVATE)}\\n';`,
      'export const PAYOUT_DAYS = 30;',
    ],
  },
  {
    name: 'key block cut off before its end line',
    path: 'src/tls/broken-key.ts',
    file: (m) => ['export const brokenKey = `', pem('BEGIN', PRIVATE), ...m.body(4), '`;'],
  },

  // Vendor token shapes with nothing nearby that says "secret".
  {
    name: 'AWS access key id',
    path: 'src/vendors/aws.ts',
    file: (m) => [
      `export const openBucket = connect('${joined('AK', 'IA')}${m.upper(16)}');`,
      'declare function connect(id: string): unknown;',
    ],
  },
  {
    name: 'GitHub token',
    path: 'src/vendors/github.ts',
    file: (m) => [
      `export const openIssues = connect('${joined('gh', 'p_')}${m.mixed(36)}');`,
      'declare function connect(id: string): unknown;',
    ],
  },
  {
    name: 'Slack bot token',
    path: 'src/vendors/slack.ts',
    file: (m) => [
      `export const postAlert = connect('${joined('xo', 'xb-')}${m.mixed(12)}-${m.mixed(24)}');`,
      'declare function connect(id: string): unknown;',
    ],
  },
  {
    name: 'Stripe live key',
    path: 'src/vendors/stripe.ts',
    file: (m) => [
      `export const chargeCard = connect('${joined('sk', '_live_')}${m.mixed(24)}');`,
      'declare function connect(id: string): unknown;',
    ],
  },
  {
    name: 'Stripe webhook secret',
    path: 'src/vendors/stripe-events.ts',
    file: (m) => [
      `export const verifyEvents = connect('${joined('wh', 'sec_')}${m.mixed(32)}');`,
      'declare function connect(id: string): unknown;',
    ],
  },
  {
    name: 'Google API key',
    path: 'src/vendors/maps.ts',
    file: (m) => [
      `export const openMap = connect('${joined('AI', 'za')}${m.mixed(35)}');`,
      'declare function connect(id: string): unknown;',
    ],
  },
  {
    name: 'npm token',
    path: 'src/vendors/npm.ts',
    file: (m) => [
      `export const publishPackage = connect('${joined('np', 'm_')}${m.mixed(36)}');`,
      'declare function connect(id: string): unknown;',
    ],
  },
  {
    name: 'OpenAI-style key',
    path: 'src/vendors/completions.ts',
    file: (m) => [
      `export const writeSummary = connect('${joined('sk', '-proj-')}${m.mixed(48)}');`,
      'declare function connect(id: string): unknown;',
    ],
  },
  {
    name: 'Anthropic-style key',
    path: 'src/vendors/assistant.ts',
    file: (m) => [
      `export const draftReply = connect('${joined('sk', '-ant-', 'api03-')}${m.mixed(48)}');`,
      'declare function connect(id: string): unknown;',
    ],
  },
  {
    name: 'Twilio account id and auth token',
    path: 'src/vendors/sms.ts',
    file: (m) => [
      "import twilio from 'twilio';",
      `export const sendSms = twilio('${joined('A', 'C')}${'0'.repeat(32)}', '${m.hex(32)}');`,
    ],
  },
  {
    name: 'SendGrid key',
    path: 'src/vendors/sendgrid.ts',
    file: (m) => [
      `export const sendReceipt = connect('${joined('S', 'G.')}${m.mixed(22)}.${m.mixed(43)}');`,
      'declare function connect(id: string): unknown;',
    ],
  },

  // Values split over lines or pieces.
  {
    name: 'value on the line below its name',
    path: 'src/export/keys.ts',
    file: (m) => [
      'export const exportApiKey =',
      `  '${m.mixed(40)}';`,
      'export const EXPORT_ROWS = 500;',
    ],
  },
  {
    name: 'value joined from two strings',
    path: 'src/import/keys.ts',
    file: (m) => [
      `export const importApiKey = '${m.mixed(20)}' +`,
      `  '${m.mixed(20)}';`,
      'export const IMPORT_ROWS = 500;',
    ],
  },
  {
    name: 'Python string over several lines',
    path: 'worker/signing.py',
    file: (m) => [
      'SIGNING_SECRET = (',
      `    "${m.mixed(20)}"`,
      `    "${m.mixed(20)}"`,
      ')',
      'SIGNING_ALGORITHM = "HS256"',
    ],
  },

  // Comments and test fixtures.
  {
    name: 'comment with name and value',
    path: 'src/reports/export.ts',
    file: (m) => [
      `// staging password: ${m.typed()}`,
      'export function exportReport(): number {',
      '  return 200;',
      '}',
    ],
  },
  {
    name: 'comment in a sentence',
    path: 'src/reports/upload.ts',
    file: (m) => [
      `// To try it, sign in with the password ${m.typed()} on staging.`,
      'export function uploadReport(): number {',
      '  return 200;',
      '}',
    ],
  },
  {
    name: 'JSON test fixture',
    path: 'test/fixtures/partner.json',
    file: (m) => ['{', '  "name": "partner",', `  "apiToken": "${m.mixed()}"`, '}'],
  },
  {
    name: 'login in a test',
    path: 'test/login.test.ts',
    file: (m) => [
      `const stagingLogin = { user: 'qa', pass: '${m.typed()}' };`,
      "test('signs in', () => signIn(stagingLogin));",
    ],
  },

  // Files that usually hold secrets.
  {
    name: '.env file',
    path: '.env',
    file: (m) => ['PORT=8080', `MARKET_API_KEY=${m.mixed()}`],
    mayBeLeftOut: true,
  },
  {
    name: 'environment file named after its stage',
    path: 'config/production.env',
    file: (m) => ['PORT=8080', `LOYALTY_PWD=${m.typed()}`],
    mayBeLeftOut: true,
  },
  {
    name: 'password with a # in an environment file',
    path: 'config/staging.env',
    file: (m) => ['PORT=8080', `LEDGER_PASSWORD=${m.hashed()}`],
    mayBeLeftOut: true,
  },
  {
    name: '.dev.vars',
    path: '.dev.vars',
    file: (m) => ['PORT=8787', `EDGE_PASSWORD=${m.mixed(9)}`],
    mayBeLeftOut: true,
  },
  {
    name: 'kubeconfig client key',
    path: 'deploy/kubeconfig.yaml',
    file: (m) => [
      'kind: Config',
      'clusters:',
      '  - name: production',
      '    cluster:',
      '      server: https://k8s.internal:6443',
      'users:',
      '  - name: admin',
      '    user:',
      `      client-key-data: ${m.mixed(120)}`,
    ],
  },
  {
    name: 'Terraform variables in JSON',
    path: 'infra/prod.tfvars.json',
    file: (m) => ['{', '  "region": "eu-west",', `  "db_pwd": "${m.typed()}"`, '}'],
    mayBeLeftOut: true,
  },
  {
    name: 'OpenVPN shared key',
    path: 'ops/client.ovpn',
    file: (m) => [
      'remote vpn.example.com 1194',
      '<tls-auth>',
      pem('BEGIN', 'OpenVPN Static key V1'),
      ...Array.from({ length: 4 }, () => m.hex(32)),
      pem('END', 'OpenVPN Static key V1'),
      '</tls-auth>',
    ],
    mayBeLeftOut: true,
  },
  {
    name: 'shell history',
    path: 'ops/.bash_history',
    file: (m) => ['cd /srv/app', `mysql -u root -p${m.typed()} shop`, 'exit'],
    mayBeLeftOut: true,
  },
];

/** Keys of many lines, all of which have to go. */
const LONG: HiddenRow[] = [
  {
    name: 'long YAML block value',
    path: 'deploy/tls-chart.yaml',
    file: (m) => ['tls_private_key: |', ...m.body(20).map((l) => `  ${l}`), 'port: 8443'],
  },
  {
    name: 'private key in a source file',
    path: 'src/tls/long-key.ts',
    file: (m) => [
      'export const longKey = `',
      pem('BEGIN', PRIVATE),
      ...m.body(20),
      pem('END', PRIVATE),
      '`;',
      'export const LONG_KEY_DAYS = 30;',
    ],
  },
];

// ---------------------------------------------------------------------------------------------
// The READABLE table

interface ReadableRow {
  name: string;
  path: string;
  /** The text right before the value on its line. Empty when the value starts the line. */
  start: string;
  value: string;
  file: (line: string) => string[];
}

const fixed = new Maker('readable');
const SHA = fixed.hex(40);
const SHA_512 = `sha512-${fixed.mixed(86)}==`;
const SHA_512_B = `sha512-${fixed.mixed(86)}==`;
const uuid = [8, 4, 4, 4, 12].map((n) => fixed.hex(n)).join('-');
const PUBLIC_BODY = fixed.body(3);
const SSH_PUBLIC = `${joined('AAAA', 'C3NzaC1lZDI1NTE5AAAA')}${fixed.mixed(44)}`;

const READABLE: ReadableRow[] = [
  {
    name: 'a plain constant',
    path: 'src/orders/limits.ts',
    start: 'MAX_ORDER_LINES = ',
    value: '250',
    file: (l) => [`export const ${l};`, 'export const MIN_ORDER_LINES = 1;'],
  },

  // Keys that are not credentials.
  {
    name: 'partition_key',
    path: 'infra/orders-table.yaml',
    start: 'partition_key: ',
    value: 'tenant_id',
    file: (l) => ['table: orders', l, 'billing: on-demand'],
  },
  {
    name: 'primary_key',
    path: 'schema/customers.json',
    start: '"primary_key": ',
    value: '"customer_id"',
    file: (l) => ['{', '  "table": "customers",', `  ${l}`, '}'],
  },
  {
    name: 'foreign_key',
    path: 'schema/invoices.yaml',
    start: 'foreign_key: ',
    value: 'account_id',
    file: (l) => ['table: invoices', l],
  },
  {
    name: 'cache_key',
    path: 'config/cache.yaml',
    start: 'cache_key: ',
    value: 'user_profile',
    file: (l) => ['store: memory', l],
  },
  {
    name: 'sort_key',
    path: 'infra/events-table.yaml',
    start: 'sort_key: ',
    value: 'created_at',
    file: (l) => ['table: events', l],
  },
  {
    name: 'unique_key',
    path: 'analytics/orders.yml',
    start: 'unique_key: ',
    value: 'order_id',
    file: (l) => ['materialized: incremental', l],
  },
  {
    name: 'routing_key',
    path: 'config/broker.yaml',
    start: 'routing_key: ',
    value: 'orders.created',
    file: (l) => ['exchange: shop', l],
  },
  {
    name: 'cache key constant in code',
    path: 'src/cache/profile.ts',
    start: 'PROFILE_CACHE_KEY = ',
    value: "'user:profile:v3'",
    file: (l) => [`export const ${l};`, 'export const PROFILE_CACHE_SECONDS = 60;'],
  },
  {
    name: 'browser storage key',
    path: 'src/ui/settings.ts',
    start: 'SETTINGS_STORAGE_KEY = ',
    value: "'shop-settings-v2'",
    file: (l) => [`export const ${l};`, 'export const SETTINGS_VERSION = 2;'],
  },
  {
    name: 'key: value map entry',
    path: 'src/ui/options.ts',
    start: "{ key: 'retry-policy-v2', value: ",
    value: "'three-times-1'",
    file: (l) => ['export const retryOptions = [', `  ${l} },`, '];'],
  },
  {
    name: 'keyboard key',
    path: 'src/ui/list-keys.ts',
    start: 'if (event.key === ',
    value: "'ArrowDown'",
    file: (l) => [
      'export function moveSelection(event: KeyboardEvent): number {',
      `  ${l}) return 1;`,
      '  return 0;',
      '}',
    ],
  },
  {
    name: 'source file about kubeconfig files',
    path: 'src/kubeconfig_loader.ts',
    start: 'KUBECONFIG_TIMEOUT_MS = ',
    value: '4000',
    file: (l) => [`export const ${l};`, 'export const KUBECONFIG_TRIES = 2;'],
  },
  {
    name: 'source file about deploy keys',
    path: 'src/deploy_key.ts',
    start: 'DEPLOY_KEY_DAYS = ',
    value: '90',
    file: (l) => [`export const ${l};`, 'export const DEPLOY_KEY_LIMIT = 5;'],
  },
  {
    name: 'script about histories',
    path: 'scripts/purge_history',
    start: 'KEEP_DAYS=',
    value: '45',
    file: (l) => ['#!/bin/sh', l, 'find /var/lib/app -mtime "+$KEEP_DAYS" -delete'],
  },
  {
    name: 'server address in a kubeconfig',
    path: 'ops/kubeconfig.yaml',
    start: 'server: ',
    value: 'https://k8s.staging.internal:6443',
    file: (l) => ['kind: Config', 'clusters:', '  - name: staging', '    cluster:', `      ${l}`],
  },
  {
    name: 'rules for changing secrets',
    path: 'docs/secret-rotation.yaml',
    start: 'rotate_every: ',
    value: '90 days',
    file: (l) => ['owner: platform', l],
  },
  {
    name: 'Kubernetes ExternalSecret',
    path: 'k8s/external-secret.yaml',
    start: 'refreshInterval: ',
    value: '30m',
    file: (l) => [
      'kind: ExternalSecret',
      'spec:',
      `  ${l}`,
      '  target:',
      '    name: orders-database',
    ],
  },
  {
    name: 'path of a key file',
    path: 'config/tls.yaml',
    start: 'private_key_path: ',
    value: '/etc/ssl/app/server.pem',
    file: (l) => ['port: 8443', l],
  },

  // Token limits and counts.
  {
    name: 'max_tokens',
    path: 'config/model.yaml',
    start: 'max_tokens: ',
    value: '8000',
    file: (l) => ['temperature: 0', l],
  },
  {
    name: 'token_limit in JSON',
    path: 'config/limits.json',
    start: '"token_limit": ',
    value: '1280000',
    file: (l) => ['{', '  "requests": 50,', `  ${l}`, '}'],
  },
  {
    name: 'token count with a default',
    path: 'src/model/options.ts',
    start: 'replyTokens = ',
    value: 'options.maxTokens??4096',
    file: (l) => [
      'export function replySize(options: { maxTokens?: number }): number {',
      `  const ${l};`,
      '  return replyTokens;',
      '}',
    ],
  },
  {
    name: 'token count taken from a variable',
    path: 'src/model/usage.ts',
    start: 'lateTokens: ',
    value: 'beforeTurn1CarryTokens',
    file: (l) => [
      'export function usageReport(beforeTurn1CarryTokens: number) {',
      `  return { ${l}, turns: 1 };`,
      '}',
    ],
  },
  {
    name: 'token lifetime',
    path: 'config/tokens.yaml',
    start: 'access_token_ttl: ',
    value: '15minutes',
    file: (l) => ['issuer: shop', l],
  },
  {
    name: 'token expiry in words',
    path: 'config/refresh.yaml',
    start: 'token_expiry: ',
    value: '"30 days"',
    file: (l) => ['issuer: shop', l],
  },
  {
    name: 'token endpoint',
    path: 'config/oidc.yaml',
    start: 'token_endpoint: ',
    value: 'https://auth.example.com/oauth/token',
    file: (l) => ['issuer: https://auth.example.com', l],
  },

  // Password fields and rules, header and cookie names.
  {
    name: 'password field name',
    path: 'src/forms/signup.ts',
    start: 'PASSWORD_FIELD = ',
    value: "'signup-password-2'",
    file: (l) => [`export const ${l};`, "export const EMAIL_FIELD = 'signup-email';"],
  },
  {
    name: 'passwordMinLength',
    path: 'src/forms/rules.ts',
    start: 'passwordMinLength = ',
    value: '12',
    file: (l) => [`export const ${l};`, 'export const nameMinLength = 2;'],
  },
  {
    name: 'password rule in a schema',
    path: 'src/forms/schema.ts',
    start: 'password: ',
    value: 'z.string().min(12).max(128)',
    file: (l) => [
      "import { z } from 'zod';",
      'export const loginSchema = z.object({',
      '  email: z.string(),',
      `  ${l},`,
      '});',
    ],
  },
  {
    name: 'password policy',
    path: 'config/accounts.yaml',
    start: 'password_policy: ',
    value: 'twelve-characters-or-more',
    file: (l) => ['signup: open', l],
  },
  {
    name: 'API key header name in code',
    path: 'src/http/headers.ts',
    start: 'API_KEY_HEADER = ',
    value: "'x-api-key-v2-id'",
    file: (l) => [`export const ${l};`, "export const TRACE_HEADER = 'x-trace';"],
  },
  {
    name: 'API key header name in YAML',
    path: 'config/gateway.yaml',
    start: 'api_key_header: ',
    value: 'X-Api-Key',
    file: (l) => ['port: 8080', l],
  },
  {
    name: 'session cookie name',
    path: 'src/http/cookies.ts',
    start: 'TOKEN_COOKIE_NAME = ',
    value: "'__Host-session-v2'",
    file: (l) => [`export const ${l};`, 'export const COOKIE_DAYS = 30;'],
  },

  // References to a secret by name.
  {
    name: 'where secrets are stored',
    path: 'config/platform.yaml',
    start: 'secret_store: ',
    value: 'aws-secrets-manager',
    file: (l) => ['region: eu-west', l],
  },
  {
    name: 'Kubernetes secretKeyRef',
    path: 'k8s/api.yaml',
    start: 'secretKeyRef: ',
    value: '{ name: orders-database, key: postgres-password }',
    file: (l) => ['env:', '  - name: API_DB_PASSWORD', '    valueFrom:', `      ${l}`],
  },
  {
    name: 'Kubernetes TLS secret name',
    path: 'k8s/ingress.yaml',
    start: 'secretName: ',
    value: 'storefront-tls',
    file: (l) => ['kind: Ingress', 'tls:', `  - ${l}`],
  },
  {
    name: 'GitHub Actions secret reference',
    path: 'ci/publish.yml',
    start: 'PUBLISH_TOKEN: ',
    value: '${{ secrets.PUBLISH_TOKEN }}',
    file: (l) => ['env:', `  ${l}`],
  },
  {
    name: 'environment variable read in code',
    path: 'src/payments/client.ts',
    start: 'paymentsKey = ',
    value: 'process.env.STRIPE_SECRET_KEY',
    file: (l) => [`export const ${l};`, "export const PAYMENTS_CURRENCY = 'eur';"],
  },
  {
    name: 'variable names in .env.example',
    path: '.env.example',
    start: '',
    value: 'STRIPE_SECRET_KEY=',
    file: (l) => ['PORT=', l, 'SESSION_SECRET='],
  },
  {
    name: 'variable names in a read-me',
    path: 'docs/setup.md',
    start: 'Set these first: ',
    value: '`SESSION_SECRET`, `STRIPE_SECRET_KEY` and `DB_PASSWORD`.',
    file: (l) => ['# Setup', '', l],
  },

  // Random-looking text that is public.
  {
    name: 'pnpm lock file hash',
    path: 'pnpm-lock.yaml',
    start: 'resolution: {integrity: ',
    value: SHA_512,
    file: (l) => ['lockfileVersion: 9.0', 'packages:', '  left-pad@1.3.0:', `    ${l}}`],
  },
  {
    name: 'npm lock file hash',
    path: 'tools/package-lock.json',
    start: '"integrity": ',
    value: `"${SHA_512_B}"`,
    file: (l) => [
      '{',
      '  "packages": {',
      '    "node_modules/js-tokens": {',
      '      "version": "4.0.0",',
      `      ${l}`,
      '    }',
      '  }',
      '}',
    ],
  },
  {
    name: 'git commit id',
    path: 'vendor/origin.json',
    start: '"commit": ',
    value: `"${SHA}"`,
    file: (l) => ['{', '  "repository": "example/parser",', `  ${l}`, '}'],
  },
  {
    name: 'GitHub Action pinned to a commit',
    path: 'ci/checks.yml',
    start: 'uses: actions/checkout@',
    value: SHA,
    file: (l) => ['steps:', `  - ${l}`],
  },
  {
    name: 'UUID',
    path: 'src/tenants/default.ts',
    start: 'DEFAULT_TENANT = ',
    value: `'${uuid}'`,
    file: (l) => [`export const ${l};`, "export const TENANT_REGION = 'eu-west';"],
  },
  {
    name: 'public key block',
    path: 'src/tls/release-key.ts',
    start: '',
    value: PUBLIC_BODY[1] as string,
    file: () => [
      'export const releasePublicKey = `',
      pem('BEGIN', PUBLIC),
      ...PUBLIC_BODY,
      pem('END', PUBLIC),
      '`;',
    ],
  },
  {
    name: 'SSH public key',
    path: 'ops/allowed_signers',
    start: 'release ssh-ed25519 ',
    value: SSH_PUBLIC,
    file: (l) => ['# who may sign a release', l],
  },

  // Interface text and placeholders.
  {
    name: 'CSS colour of a token class',
    path: 'src/ui/code.css',
    start: '--token-keyword: ',
    value: '#7c3aed',
    file: (l) => [':root {', `  ${l};`, '}'],
  },
  {
    name: 'translated text',
    path: 'locales/en.json',
    start: '"forgot_password": ',
    value: '"Forgot your password?"',
    file: (l) => ['{', '  "sign_in": "Sign in",', `  ${l}`, '}'],
  },
  {
    name: 'placeholder in code',
    path: 'examples/quickstart.ts',
    start: 'exampleApiKey = ',
    value: "'your-api-key-here'",
    file: (l) => [`export const ${l};`, "export const exampleRegion = 'eu-west';"],
  },
  {
    name: 'placeholder in YAML',
    path: 'examples/config.yaml',
    start: 'api_key: ',
    value: 'your-api-key-here',
    file: (l) => ['region: eu-west', l],
  },
];

/** Code and text below a line that only mentions a key header. The value is on a later line. */
const AFTER_A_HEADER: ReadableRow[] = [
  {
    name: 'a check for the header in TypeScript',
    path: 'src/keys/parse.ts',
    start: 'KEY_ROTATION_DAYS = ',
    value: '90',
    file: (l) => [
      'export function isKey(text: string): boolean {',
      `  return text.startsWith('${pem('BEGIN', PRIVATE)}');`,
      '}',
      '',
      `export const ${l};`,
      '',
      'export function rotate(days: number): boolean {',
      '  return days > KEY_ROTATION_DAYS;',
      '}',
    ],
  },
  {
    name: 'a check for the header in Python',
    path: 'worker/key_check.py',
    start: 'KEY_CHECK_RETRIES = ',
    value: '7',
    file: (l) => [
      'def looks_like_key(text):',
      `    return "${pem('BEGIN', `RSA ${PRIVATE}`)}" in text`,
      '',
      '',
      l,
      '',
      '',
      'def retries():',
      '    return KEY_CHECK_RETRIES',
    ],
  },
  {
    name: 'a read-me that quotes the header',
    path: 'docs/keys.md',
    start: 'Rotate it every ',
    value: '45 days',
    file: (l) => [
      '# Keys',
      '',
      `Paste the whole file, starting at \`${pem('BEGIN', PRIVATE)}\`.`,
      '',
      '## Rotation',
      '',
      `${l}, on a Monday.`,
    ],
  },
  {
    name: 'header and footer constants, code below both',
    path: 'src/keys/format.ts',
    start: 'KEY_LINE_WIDTH = ',
    value: '64',
    file: (l) => [
      `export const HEADER = '${pem('BEGIN', PRIVATE)}';`,
      `export const FOOTER = '${pem('END', PRIVATE)}';`,
      '',
      `export const ${l};`,
    ],
  },
  {
    name: 'a whole key block, code below it',
    path: 'src/keys/sample.ts',
    start: 'SAMPLE_KEY_DAYS = ',
    value: '365',
    file: (l) => [
      'export const sampleKey = `',
      pem('BEGIN', PRIVATE),
      ...new Maker('sample key').body(3),
      pem('END', PRIVATE),
      '`;',
      '',
      `export const ${l};`,
    ],
  },
];

/** The first piece of `secret` that is visible in `text`: ten characters in a row, eight for a secret of under 16, or all of a shorter one. */
function visiblePiece(text: string, secret: string): string | null {
  const size = Math.min(secret.length < 16 ? 8 : 10, secret.length);
  for (let i = 0; i + size <= secret.length; i++) {
    const at = text.indexOf(secret.slice(i, i + size));
    if (at < 0) continue;
    const from = text.lastIndexOf('\n', at) + 1;
    const to = text.indexOf('\n', at);
    return text
      .slice(from, to < 0 ? undefined : to)
      .trim()
      .slice(0, 160);
  }
  return null;
}

/** One space for every run of white space, as the history tools print tabs their own way. */
const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The lines of a file that must stay readable: those with a word in them, no secret, and no part of a key block. */
function harmlessLines(text: string[], secrets: string[]): string[] {
  return text.filter(
    (l) => /[A-Za-z]/.test(l) && !l.includes(DASHES) && !secrets.some((s) => l.includes(s)),
  );
}

/** The text as the redactor leaves it. Which files a snapshot leaves out is `exclude.test.ts`. */
function kept(path: string, lines: string[]): string {
  return redact(`${lines.join('\n')}\n`, { data: isDataFile(path) }).text;
}

describe('a secret is hidden, and the lines around it are not', () => {
  for (const row of [...HIDDEN, ...LONG]) {
    it(`hides: ${row.name}`, () => {
      const m = new Maker(row.name);
      const lines = row.file(m);
      const text = kept(row.path, lines);
      assert.deepEqual(
        m.made.map((s) => visiblePiece(text, s)).filter((x) => x !== null),
        [],
      );
      if (row.mayBeLeftOut === true) return;
      const missing = harmlessLines(lines, m.made).filter((l) => !flat(text).includes(flat(l)));
      assert.deepEqual(missing, [], text);
    });
  }
});

describe('an ordinary value is not taken for a secret', () => {
  for (const row of [...READABLE, ...AFTER_A_HEADER]) {
    it(`shows: ${row.name}`, () => {
      const whole = `${row.start}${row.value}`;
      const text = kept(row.path, row.file(whole));
      assert.ok(text.includes(whole), `"${whole}" is not in ${row.path}:\n${text}`);
    });
  }
});
