/**
 * What the snapshot redactor hides and what it leaves readable, checked on real spellings: how code, settings, commands,
 * databases and prose give a value to a name. Each value is made up. A word such as `kitten` stands for a password that
 * is a plain word: only the name beside it says what it is.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { isDataFile, lineCount, redact } from './redact.ts';

/** The text as a snapshot keeps it for a file with this name. */
function read(path: string, text: string): string {
  const out = redact(text, { data: isDataFile(path) });
  assert.equal(lineCount(out.text), lineCount(text), `${path}: a line break was touched`);
  assert.equal(
    redact(out.text, { data: isDataFile(path) }).text,
    out.text,
    `${path}: a second pass changes the text`,
  );
  return out.text;
}

const KEY_LINES = [
  `${'MIIE'}vQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj`,
  'MzEfYyjiWA4R4M2bS1GB4t7NXp98C3SC6dVMvDuictGeurT8jNbvJZHtCSuYEvu',
  'Zq81kXw3==',
];
const none = (text: string, secrets: readonly string[]): void =>
  assert.deepEqual(
    secrets.filter((s) => text.includes(s)),
    [],
    text.slice(0, 1_500),
  );
const begin = (kind: string): string => `-----${'BEGIN'} ${kind}-----`;
const end = (kind: string): string => `-----${'END'} ${kind}-----`;
const PRIVATE = `${'PRIVATE'} KEY`;

/** What it is, the file, its text, the secrets in it. */
const HIDDEN: [string, string, string, string[]][] = [
  // Code: the ways a value is given to a name.
  ['a typed constant', 'src/a.ts', "export const dbPassword: string = 'kitten';", ['kitten']],
  [
    'a type with a parameter',
    'src/a.ts',
    "const apiToken: Readonly<string> = 'Zq81kXw3Lm5T';",
    ['Zq81kXw3Lm5T'],
  ],
  [
    'a class field',
    'src/a.ts',
    "class A { private readonly clientSecret: string = 'kitten-blue'; }",
    ['kitten-blue'],
  ],
  ['Go', 'a.go', 'dbPassword := "kitten"', ['kitten']],
  ['Rust', 'a.rs', 'const JWT_SECRET: &str = "kitten";', ['kitten']],
  ['a C# property', 'A.cs', 'public string DbPassword { get; set; } = "kitten";', ['kitten']],
  ['a hash arrow', 'a.rb', "config = { :password => 'kitten' }", ['kitten']],
  ['?? fallback', 'src/a.ts', "const password = process.env.DB_PASSWORD ?? 'kitten';", ['kitten']],
  [
    '|| fallback on the next line',
    'src/a.ts',
    "const password = process.env.DB_PASSWORD\n  || 'kitten';",
    ['kitten'],
  ],
  ['Ruby or', 'a.rb', "password = ENV['DB_PASSWORD'] or 'kitten'", ['kitten']],
  ['getenv default', 'a.py', 'password = os.getenv("DB_PASSWORD", "kitten")', ['kitten']],
  [
    'getenv default with the name only in the call',
    'a.py',
    'value = os.environ.get("DB_PASSWORD", "kitten")',
    ['kitten'],
  ],
  ['environment entry', 'a.py', "os.environ['DB_PASSWORD'] = 'kitten'", ['kitten']],
  ['a setter', 'A.java', 'config.setPassword("kitten");', ['kitten']],
  ['a header', 'src/a.ts', "headers.set('X-Api-Key', 'Zq81kXw3Lm5T');", ['Zq81kXw3Lm5T']],
  ['define()', 'a.php', "define('DB_PASSWORD', 'kitten');", ['kitten']],
  ['#define', 'a.h', '#define WIFI_PASSWORD "kitten"', ['kitten']],
  ['the value on the next line', 'src/a.ts', "const password =\n  'kitten';", ['kitten']],
  [
    'a value from two strings',
    'src/a.ts',
    "const apiKey = 'Zq81kXw3' + 'Lm5TPv92';",
    ['Zq81kXw3', 'Lm5TPv92'],
  ],
  [
    'a value inside an object',
    'src/a.ts',
    "secrets: { password: { value: 'kitten' } }",
    ['kitten'],
  ],
  [
    'a string over several lines',
    'a.py',
    'TOKEN = """\nZq81kXw3Lm5TPv92\n"""\n',
    ['Zq81kXw3Lm5TPv92'],
  ],
  ['JSON inside a string', 'src/a.ts', 'const body = \'{"password":"kitten"}\';', ['kitten']],
  [
    'a query in a string',
    'src/a.ts',
    'fetch("/api?token=a8f7d6e5c4b3a291&page=1")',
    ['a8f7d6e5c4b3a291'],
  ],
  [
    'a connection string',
    'src/a.ts',
    'const c = "Server=db;User Id=sa;Pwd=kitten;Encrypt=true";',
    ['kitten'],
  ],
  ['a placeholder default', 'A.java', '@Value("${jwt.secret:kitten}") String s;', ['kitten']],
  ['no name at all', 'src/a.ts', "send('9XkQ2mVb7LpR4tWz8NcY5sHd');", ['9XkQ2mVb7LpR4tWz8NcY5sHd']],
  // Settings.
  ['an INI password that is a word', 'deploy/app.ini', 'pass = kitten', ['kitten']],
  ['a password of digits', 'deploy/app.ini', 'db_password=482913', ['482913']],
  ['a value that begins with digits', 'config/app.yaml', 'password: 12345-abcde', ['12345-abcde']],
  [
    'a Kubernetes environment entry',
    'k8s/app.yaml',
    'env:\n  - name: DB_PASSWORD\n    value: kitten\n',
    ['kitten'],
  ],
  [
    'a Terraform default',
    'infra/main.tf',
    'variable "db_password" {\n  type    = string\n  default = "kitten"\n}',
    ['kitten'],
  ],
  [
    'a password that begins like an address of a store',
    'app.yaml',
    'a_password: vault:tulip99\nb_password: env:roses2024\nc_password: ssm:/x9KqTulip44z/lily\nd_password: "file:daffodil"',
    ['tulip99', 'roses2024', 'x9KqTulip44z', 'daffodil'],
  ],
  [
    'a password that a function hands out on a line of its own',
    'src/a.ts',
    'function getDbPassword(): string {\n  // later from the vault\n  return "tulip2024";\n}\nconst token = () => {\n  return "roses2024garden";\n};',
    ['tulip2024', 'roses2024garden'],
  ],
  [
    'the same in Python',
    'a.py',
    'def get_password(self) -> str:\n    return "Fikodo-2378!"\n',
    ['Fikodo-2378'],
  ],
  [
    'what a token is signed with',
    'src/a.ts',
    'jwt.sign({ sub: id }, "tulip2024garden", { expiresIn: "1h" });\njwt.verify(t, `roses2024garden`);\ncreateHmac("sha256", "lily2024garden").update(body);\napp.use(cookieParser("daffodil2024"));',
    ['tulip2024', 'roses2024', 'lily2024', 'daffodil2024'],
  ],
  [
    'the same in Java and C#',
    'A.java',
    'Key k = Keys.hmacShaKeyFor("tulip2024garden".getBytes(UTF_8));\nvar s = new SymmetricSecurityKey(Encoding.UTF8.GetBytes("roses2024garden"));',
    ['tulip2024', 'roses2024'],
  ],
  [
    'the passwords of a table in a README',
    'README.md',
    '| User | Password |\n|---|:---:|\n| admin | tulip2024 |\n| ann | `lily-2025!` |\n\n| Default password | roses2024 |\n',
    ['tulip2024', 'lily-2025', 'roses2024'],
  ],
  [
    'a Terraform default with its marks in a column',
    'infra/main.tf',
    'variable "db_password" {\n  description = "The orders database"\n  default     = "kitten"\n}',
    ['kitten'],
  ],
  [
    'a YAML list',
    'config/app.yaml',
    'passwords:\n  - kitten99\n  - tiger77\n',
    ['kitten99', 'tiger77'],
  ],
  ['a YAML value below its key', 'config/app.yaml', 'password:\n  kitten\nport: 80\n', ['kitten']],
  ['an XML element', 'a.xml', '<Password>kitten</Password>', ['kitten']],
  ['XML attributes', 'web.config', '<add key="DbPassword" value="kitten" />', ['kitten']],
  [
    'a property list',
    'Info.plist',
    '<key>MapsAPIKey</key>\n<string>Zq81kXw3Lm5TPv92</string>',
    ['Zq81kXw3Lm5TPv92'],
  ],
  [
    'a kubeconfig client key',
    'kubeconfig',
    `users:\n- name: dev\n  user:\n    client-key-data: ${'LS0t'}LS1CRUdJTiBSU0EgUFJJVkFURSBLRVktLS0tLQpNSUlFb3dJQkFBS0NBUUVB\n`,
    [`${'LS0t'}LS1CRUdJTiBSU0EgUFJJVkFURSBLRVktLS0tLQpNSUlFb3dJQkFBS0NBUUVB`],
  ],
  [
    'a public name that holds a secret',
    'config/app.yaml',
    'token_url: https://x.example.com/t/9XkQ2mVb7LpR4tWz8NcY\n',
    ['9XkQ2mVb7LpR4tWz8NcY'],
  ],
  [
    'a routing key that is a key',
    'config/app.yaml',
    'routing_key: 0a1b2c3d4e5f60718293a4b5c6d7e8f9\n',
    ['0a1b2c3d4e5f60718293a4b5c6d7e8f9'],
  ],
  // Commands and databases.
  ['curl', 'bin/up.sh', 'curl -u deploy:kitten-blue https://x.example.com', ['kitten-blue']],
  ['a password option', 'bin/up.sh', 'pgrestore --user app --password kitten dump.bin', ['kitten']],
  ['mysql', 'bin/up.sh', 'mysqldump -u root -pkitten99 app > all.sql', ['kitten99']],
  ['sshpass', 'bin/up.sh', 'sshpass -p "kitten blue" ssh deploy@x', ['kitten blue']],
  ['a shell variable', 'bin/up.sh', 'export PGPASSWORD=kitten', ['kitten']],
  ['a Dockerfile', 'Dockerfile', 'ENV ADMIN_PASSWORD kitten', ['kitten']],
  [
    'a database user',
    'db/users.sql',
    "CREATE USER app IDENTIFIED BY 'kitten';\nALTER ROLE app PASSWORD 'tiger';\n",
    ['kitten', 'tiger'],
  ],
  [
    'a Redis address with no user',
    'src/a.ts',
    "const url = 'redis://:kitten@cache:6379';",
    ['kitten'],
  ],
  // A mark at the start of a value is no reference by itself.
  [
    'a mark before a password in settings',
    'config/app.yaml',
    'a_password: "!QAZ2wsx3edc"\nb_password: "@dmin2024"\nc_password: \'*Winter2024\'\nd_password: "%Tulip2024x"\ne_password: "$tr0ngTulip99"\nf_password: "$ecret"\ng_password: "&Tulip2024"\nh_password: "<Tulip2024>"\ni_password: "{Tulip2024}"\n',
    ['QAZ2', 'dmin2024', 'Winter', 'Tulip2024', 'tr0ng', 'ecret"'],
  ],
  [
    'the same without quotes',
    'config/app.properties',
    'a.password=!QAZ2wsx3edc\nb.password=@dmin2024\nc.password=*Winter2024\nd.password=%Tulip2024x\ne.password=$tr0ngTulip99\nf.password=(Tulip2024\ng.password==Tulip2024\nh.password=~Tulip2024\n',
    ['QAZ2', 'dmin2024', 'Winter', 'Tulip2024', 'tr0ng'],
  ],
  [
    'the same in code',
    'src/a.ts',
    "const aPassword = '!QAZ2wsx3edc'; const bPassword = '@dmin2024'; const cPassword = '$tr0ngTulip99'; const dPassword = 'geheim$parole'; const ePassword = 'P@$sword';",
    ['QAZ2', 'dmin2024', 'tr0ng', 'geheim', 'P@$sword'],
  ],
  [
    'a value after a YAML tag or anchor',
    'config/app.yaml',
    'password: !!str kitten\nother_password: &main tiger99\n',
    ['kitten', 'tiger99'],
  ],
  [
    'a default for a variable with any name',
    'docker-compose.yml',
    'services:\n  db:\n    environment:\n      POSTGRES_PASSWORD: ${DB_PW:-kitten}\n      MYSQL_PASSWORD: "${A:-${B:-tiger}}"\n',
    ['kitten', 'tiger'],
  ],
  [
    'a signing secret that is a sentence',
    'appsettings.json',
    '{\n  "JwtSecret": "This is my super secret key for signing tokens",\n  "TokenKey": "super secret unguessable key",\n  "Token": "This is my secret key"\n}',
    ['super secret', 'my secret'],
  ],
  [
    'the same in code',
    'src/a.ts',
    "const jwtSecret = 'This is my super secret key';\nconst sessionSecret = 'the cat sleeps on the keyboard';",
    ['super secret', 'keyboard'],
  ],
  [
    'a password of a role or a service',
    'config/app.yaml',
    'read_password: sunflower\nexisting_password: tulip-garden\nhash_secret: tulipgarden\nverify_token: sunflower\npassword_service: sunflower\npassword_store: tulip-garden\npassword_text: tulipgarden\nsecret_version: sunflower\n',
    ['sunflower', 'tulip'],
  ],
  [
    'a password that a function hands out',
    'src/a.ts',
    "export const getPassword = () => 'kitten';\nfunction readDbPassword() { return 'tiger-blue'; }\nconst checkPassword = 'Tiger-2024!';",
    ['kitten', 'tiger-blue', 'Tiger-2024'],
  ],
  [
    'a secret turned into bytes',
    'a.go',
    'var jwtSecret = []byte("kitten")\nvar key = createSecretKey(Buffer.from("tiger-garden"))\n',
    ['kitten', 'tiger-garden'],
  ],
  [
    'a secret turned into bytes, more ways',
    'A.java',
    'String secret = Base64.getEncoder().encodeToString("kitten".getBytes());\nbyte[] secret = "tiger-blue".getBytes(UTF_8);\nvar signingKey = Keys.hmacShaKeyFor(Decoders.BASE64.decode("tulipgarden"));',
    ['kitten', 'tiger-blue', 'tulipgarden'],
  ],
  ['React state', 'src/a.tsx', "const [password, setPassword] = useState('kitten');", ['kitten']],
  [
    'a fallback of a lookup that is no name',
    'a.py',
    'password = config.get("db.pw", "kitten")',
    ['kitten'],
  ],
  // Several secrets under one name.
  [
    'passwords by user in code',
    'src/a.ts',
    "export const PASSWORDS = {\n  ann: 'kitten',\n  bob: 'tiger99',\n};\nconst passwords = { ann: 'lily-garden', label: 'Pick one' };",
    ['kitten', 'tiger99', 'lily-garden'],
  ],
  [
    'passwords by user in settings',
    'config/app.yaml',
    'passwords:\n  ann: kitten\n  # The other one.\n  bob: "tiger99" # old\nport: 80\n',
    ['kitten', 'tiger99'],
  ],
  [
    'passwords by user in JSON',
    'config/app.json',
    '{\n  "passwords": {\n    "ann": "kitten",\n    "bob":"tiger99"\n  },\n  "port": 80\n}',
    ['kitten', 'tiger99'],
  ],
  // Text.
  [
    'a password in bold',
    'README.md',
    '- **Password:** kitten\n- **Admin password**: `tiger99`\n',
    ['kitten', 'tiger99'],
  ],
  [
    'a password with a mark at its end',
    'src/a.ts',
    '// Sign in with the password Kitten-2024! on staging, or with the password Tiger-6286+ here.',
    ['Kitten-2024', 'Tiger-6286'],
  ],
  ['a comment', 'src/a.ts', '// The staging password is kitten-99x, ask Ann.', ['kitten-99x']],
  ['a read-me', 'README.md', 'Use Tiger77Lily as the staging password.', ['Tiger77Lily']],
  ['a password changed to', 'README.md', 'Set the admin password to kitten99 again', ['kitten99']],
  // Token shapes.
  [
    'Stripe webhook',
    'src/a.ts',
    `const s = '${'whsec'}_9XkQ2mVb7LpR4tWz8NcY5sHd';`,
    ['9XkQ2mVb7LpR4tWz8NcY5sHd'],
  ],
  [
    'Vault',
    'src/a.ts',
    `const s = '${'hvs'}.CAESIJ9XkQ2mVb7LpR4tWz8NcY5sHd';`,
    ['CAESIJ9XkQ2mVb7LpR4tWz8NcY5sHd'],
  ],
  [
    'a signed Azure address',
    'src/a.ts',
    "const u = 'https://x.blob.core.windows.net/c?sv=2022&sig=9XkQ2mVb7LpR4tWz8NcY5sHd%3D';",
    ['9XkQ2mVb7LpR4tWz8NcY5sHd'],
  ],
  [
    'Twilio',
    'src/a.ts',
    `twilio('${'AC'}0a1b2c3d4e5f60718293a4b5c6d7e8f9', 'f9e8d7c6b5a493827160f5e4d3c2b1a0');`,
    ['f9e8d7c6b5a493827160f5e4d3c2b1a0'],
  ],
  [
    'a password hash',
    'db/seed.ts',
    `const h = '$2b$12$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';`,
    ['N9qo8uLOickgx2ZMRZoMye'],
  ],
  // Keys.
  [
    'a key in a string of lines',
    'src/a.py',
    `KEY = '${begin(PRIVATE)}\\n' \\\n  '${KEY_LINES[0]}\\n' \\\n  '${KEY_LINES[1]}\\n' \\\n  '${end(PRIVATE)}'\nDAYS = 3\n`,
    KEY_LINES.slice(0, 2),
  ],
  [
    'a key on one line',
    'config/account.json',
    `  "private_key": "${begin(PRIVATE)}\\n${KEY_LINES.join('\\n')}\\n${end(PRIVATE)}\\n",`,
    KEY_LINES,
  ],
  [
    'a key that never ends',
    'keys/a.txt',
    `${begin(`RSA ${PRIVATE}`)}\n${KEY_LINES.join('\n')}\n`,
    KEY_LINES,
  ],
  [
    'a key below a line that only mentions one',
    'keys/a.md',
    `Paste it from \`${begin(PRIVATE)}\` on.\n\n## Example\n\n${KEY_LINES[0]}\n${KEY_LINES[1]}\n`,
    KEY_LINES.slice(0, 2),
  ],
  [
    'an OpenVPN key',
    'vpn/client.conf',
    `${begin('OpenVPN Static key V1')}\n0a1b2c3d4e5f60718293a4b5c6d7e8f9\n${end('OpenVPN Static key V1')}\n`,
    ['0a1b2c3d4e5f60718293a4b5c6d7e8f9'],
  ],
  // Files read for their names only.
  [
    'an environment file',
    'config/production.env',
    '# Ann\'s own: tiger\nDB_HOST=db.internal\nDB_PASSWORD="kitten\nblue"\nNOT A SETTING lily\n',
    ['tiger', 'db.internal', 'kitten', 'blue', 'lily'],
  ],
  [
    'an example environment file',
    '.env.example',
    'STRIPE_KEY=kitten\nDEBUG=true\n',
    ['kitten', 'true'],
  ],
  ['worker variables', '.dev.vars', 'SESSION=kitten\n', ['kitten']],
  // Rows of people.
  [
    'a CSV',
    'backup/users.csv',
    'id,plan,email,password_hash\n1,pro,ann@example.com,kitten\n',
    ['ann@example.com', 'kitten'],
  ],
  [
    'a CSV with no first line',
    'backup/users.csv',
    '1,ann@example.com,+44 20 7946 0958\n',
    ['ann@example.com', '7946'],
  ],
  [
    'a dump',
    'backup/dump.sql',
    "CREATE TABLE users (\n  id int,\n  plan text,\n  email text\n);\nINSERT INTO users VALUES (1,'pro','ann (home) at example'),(2,'free','bob');\n",
    ['ann (home)', 'bob'],
  ],
  [
    'a dump with comments in it',
    'db/seed.sql',
    "INSERT INTO users (name, password) VALUES\n-- the admin's account, (old)\n('ann', 'kitten'), /* don't\n, copy */ ('bob', 'tiger'),\n# Ann's\n('eve', 'lily');\n",
    ['kitten', 'tiger', 'lily'],
  ],
  [
    'a setting in a row',
    'db/seed.sql',
    "INSERT INTO settings (name, value) VALUES ('smtp_password', 'kitten'), ('smtp_host', 'mail');\n",
    ['kitten'],
  ],
  [
    'a setting in a row of a CSV',
    'data/settings.csv',
    'name,value\nsmtp_password,kitten\nsmtp_host,mail\n',
    ['kitten'],
  ],
  [
    'telephone and card numbers',
    'data/list.csv',
    'a,b,c\n+442079460958,020 7946 0958,4111 1111 1111 1111\n(555) 123-4567,555-123-4567,4111111111111111\n',
    ['7946', '4567', '1111'],
  ],
  [
    'a dump by COPY',
    'backup/dump.sql',
    'COPY public.users (id, full_name, plan) FROM stdin;\n1\tAnn Lee\tpro\n\\.\n',
    ['Ann Lee'],
  ],
];

/** What it is, the file, its text: nothing in it may change. */
const READABLE: [string, string, string][] = [
  [
    'keys of tables',
    'config/app.yaml',
    'partition_key: tenant_id\nprimary_key: order_id\nforeign_key: customer_id\nsort_key: created_at\nunique_key: email_address\n',
  ],
  [
    'a cache key',
    'src/a.ts',
    "const CACHE_KEY = 'user:profile:v3';\nconst THEME_STORAGE_KEY = 'shop.theme.v1';",
  ],
  ['a routing key', 'config/app.yaml', 'routing_key: orders.created.v2\n'],
  ['a cache key in CI', '.github/workflows/a.yml', 'cache-key: node-20-deps\n'],
  [
    'limits',
    'src/a.ts',
    'const maxTokens = options.maxTokens ?? 4096;\nlateTokens: beforeTurn1CarryTokens,',
  ],
  [
    'times',
    'config/app.yaml',
    'token_ttl: 15minutes\npassword_expiry: "30 days"\naccess_token_lifetime: 3600\n',
  ],
  [
    'addresses',
    'config/app.yaml',
    'token_url: https://auth.example.com/oauth2/token\nsecret_store: aws-secrets-manager\n',
  ],
  [
    'names of fields',
    'src/a.ts',
    "const PASSWORD_FIELD = 'user_password';\nconst API_KEY_HEADER = 'X-Api-Key-V2';\nconst SESSION_COOKIE = '__Host-session-v2';",
  ],
  [
    'a policy',
    'config/app.yaml',
    'password_policy: at least 12 characters\npassword_min_length: 12\n',
  ],
  [
    'a form',
    'src/a.tsx',
    '<input type="password" name="password" placeholder="At least 8 characters" />\n<label htmlFor="password">Password</label>',
  ],
  [
    'a prompt',
    'a.py',
    'password = getpass("Password: ")\nraise ValueError("token must be 43 characters")',
  ],
  [
    'a test name',
    'test/a.test.ts',
    "it('rejects a wrong password', () => {\n  expect(token).toBe('abc');\n});",
  ],
  [
    'translations',
    'locales/en.json',
    '{\n  "password": "Password",\n  "forgot_password": "Forgot your password?",\n  "token_expired": "Your token has expired"\n}',
  ],
  [
    'translations in another language',
    'locales/fr.json',
    '{\n  "password": "Mot de passe",\n  "secret": "Phrase secr\u00e8te"\n}',
  ],
  [
    'references',
    'config/app.yaml',
    'password: ${DB_PASSWORD}\napi_key: ${{ secrets.API_KEY }}\ntoken: $TOKEN\nsecret: "{{ vault_secret }}"\nclient_secret: <your secret>\n',
  ],
  ['placeholders', 'config/app.yaml', 'api_key: your-api-key-here\npassword: "********"\n'],
  [
    'names of Kubernetes secrets',
    'k8s/app.yaml',
    'secretName: tls-cert-2\nimagePullSecrets:\n  - name: regcred\nvalueFrom:\n  secretKeyRef:\n    name: app-secrets\n    key: db-password\n',
  ],
  [
    'a schema',
    'api/schema.json',
    '{ "password": { "type": "string", "minLength": 8 }, "token": { "$ref": "#/components/Token" } }',
  ],
  [
    'types',
    'src/a.ts',
    'type Login = { password: string; token?: string | null };\nfunction check(password: string): boolean {\n  return password.length > 8;\n}',
  ],
  [
    'a lookup',
    'src/a.ts',
    "const key = config['clientSecret'];\nconst secret = await vault.read('kv/prod/stripe');\nconst t = getToken(req, 'session');",
  ],
  [
    'a fingerprint',
    'package.json',
    '"integrity": "sha512-9XkQ2mVb7LpR4tWz8NcY5sHd9XkQ2mVb7LpR4tWz8NcY5sHd=="',
  ],
  [
    'a pinned action',
    '.github/workflows/a.yml',
    '- uses: actions/checkout@0a1b2c3d4e5f60718293a4b5c6d7e8f901234567\n  with:\n    token: ${{ secrets.GITHUB_TOKEN }}\n',
  ],
  [
    'a class name',
    'A.java',
    'new OAuth2AuthorizationServerConfigurerAdapter("OAuth2AuthorizationServerConfigurerAdapter");',
  ],
  [
    'a pattern',
    'src/a.ts',
    "const TOKEN_PATTERN = '^[A-Za-z0-9_-]{43}$';\nconst secretPattern = /^sk-[a-z]+$/;",
  ],
  [
    'text about secrets',
    'README.md',
    'Add token v2 migration. The API key allows 100 calls per minute. Keep it in the secret s3 bucket.\nThe password must have 8 characters. Reset password within 24h.',
  ],
  [
    'a public key',
    'keys/a.pub',
    `const publicKey = '${'ssh'}-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7VJTUt9Us8cKj';`,
  ],
  [
    'values that are filled in',
    'config/app.yaml',
    'a_password: !Ref DbPassword\nb_password: !vault |\nc_password: *main\nd_password: ${DB_PASSWORD:?set it in your shell}\ne_password: "@db.password@"\nf_password: "%DB_PASSWORD%"\ng_password: "{{ vault.db }}"\nh_password: ${env:DB_PASSWORD}\ni_password: ${db-password}\nj_password: "$DB_PASSWORD_2"\nsecrets: inherit\n',
  ],
  [
    'values that are filled in, in code',
    'src/a.ts',
    "const password = `${user.password}`;\nlogger.info(`password=${args[0]} token: ${t.token1}`);\nconst query = 'WHERE password = @password';\nconst dbPassword = '%s';\nconst auth = `token: {0.key_id} {name}`;",
  ],
  [
    'the rules for a password',
    'app/SignUp.php',
    "'password' => 'required|string|min:12|confirmed',\n'token' => 'required|string|size:64',\n'new_password' => ['required', 'confirmed', 'min:12'],",
  ],
  [
    'a table about passwords, and one after it',
    'README.md',
    '| Option | Password | SSO |\n|---|---|---|\n| MFA | yes | no |\n| Shortest | 12 | n/a |\n| Hash | argon2id | - |\n\n| Plan | Code |\n|---|---|\n| Pro | pro2024x |\n',
  ],
  [
    'what else a call that signs is given',
    'src/a.ts',
    'jwt.sign({ sub: "user12345" }, SECRET, { expiresIn: "12h30m", issuer: "shop24x" });\ncreateHmac("sha256", process.env.KEY).update("order-2024x");',
  ],
  [
    'a function that says what is wrong with a password',
    'src/a.ts',
    'function passwordHint() {\n  return "Use 8 letters and 1 digit";\n}\nfunction label() {\n  return "plan-2024x";\n}',
  ],
  [
    'which entry of a secret store is used',
    'app.yaml',
    'db_password: vault:secret/data/orders#password\nadmin_password: env:DB_PASSWORD\nsecret_arn: arn:aws:secretsmanager:eu-west-1:123456789012:secret:prod/db-AbCdEf\nkms_key: alias/orders-key\nsmtp_password: ssm:/prod/mail/password',
  ],
  [
    'where a secret is looked up',
    'a.py',
    'password = config.get("database", "db_password")\nsecret = vault.get("secret", "db/creds/readonly")\nsecret = client.get_secret_value(SecretId="prod/payments/stripe")\ndef token(cred, key="token_uri"): pass',
  ],
  [
    'which secret goes where',
    'k8s/a.yaml',
    'kind: ExternalSecret\nspec:\n  data:\n    - secretKey: ORDERS_DB_PASSWORD\n      remoteRef:\n        key: prod/orders/db\n    - secretKey: username\n      remoteRef:\n        key: prod/orders/db\n',
  ],
  [
    'secrets of a build',
    '.github/workflows/a.yml',
    'with:\n  secrets: |\n    NPM_TOKEN=${{ secrets.NPM_TOKEN }}\n    "GIT_TOKEN=${{ github.token }}"\n',
  ],
  [
    'settings about secrets',
    'config/app.yaml',
    'password_store: keychain\npassword_provider: ldap\nsecret_version: latest\npassword_manager: bitwarden\nsecrets:\n  provider: vault\n  enabled: true\n  region: eu-west-1\n',
  ],
  [
    'labels in source code',
    'src/i18n/fr.ts',
    "export const fr = { password: 'Mot de passe', secret: 'Cl\u00e9 secr\u00e8te', token: 'Jeton' };",
  ],
  [
    'a label in another alphabet',
    'src/a.ts',
    "const labels = { password: 'Cl\u00e9 secr\u00e8te' };",
  ],
  [
    'dates, sizes, credits and versions',
    'db/seed.sql',
    "INSERT INTO plans (name, credits, credit_limit, starts_on) VALUES ('pro', 5000, '1 000 000', '2024-01-15');\nINSERT INTO limits (name, max_bytes, mobile) VALUES ('upload', 1073741824, 'yes');\nINSERT INTO schema_migrations (version, commit_hash) VALUES ('20240102030405', 'none');\nINSERT INTO days VALUES (1, '2024-01-15', '2024-01-15 10:22:33+00', 1.5, true);\n",
  ],
  [
    'rates by day',
    'data/fx-rates.csv',
    'date,rate,from_to,server\n2024-01-15,1.0823,2024-01-15 - 2024-02-15,192.168.100.200\n15.01.2024,1.09,01/15/2024,10.0.0.1\n',
  ],
  ['rows without people', 'data/countries.csv', 'country,code,population\nFrance,FR,68000000\n'],
  [
    'rows of settings',
    'db/seed.sql',
    "INSERT INTO roles (name, level) VALUES ('admin', 9), ('viewer', 1);\nSELECT name FROM roles;\n",
  ],
  ['a Docker user', 'bin/up.sh', 'docker run --user node:node -p 8080:8080 app\n'],
  [
    'a scheme with an address',
    'README.md',
    'Write to ann@example.com or see https://example.com/a@b.',
  ],
];

describe('one redactor: what it hides', () => {
  for (const [name, path, text, secrets] of HIDDEN) {
    it(`hides ${name}`, () => {
      const out = read(path, text);
      for (const secret of secrets)
        assert.ok(!out.includes(secret), `"${secret}" is visible in ${path}:\n${out}`);
      assert.match(out, /\[redacted: [a-z-]+\]/);
    });
  }
});

describe('one redactor: what it leaves readable', () => {
  for (const [name, path, text] of READABLE)
    it(`shows ${name}`, () => assert.equal(read(path, text), text));

  it('keeps the names of an environment file, and says which have no value', () => {
    assert.equal(
      read('.env.example', '# Ask Ann\nSTRIPE_KEY=sk\nEMPTY=\nexport PORT=80\n'),
      '# [redacted: env]\nSTRIPE_KEY=[redacted: env]\nEMPTY=\nexport PORT=[redacted: env]\n',
    );
  });
  it('keeps the columns and the harmless values of a table', () => {
    assert.equal(
      read('users.csv', 'id,plan,email\n1,pro,ann@example.com\n'),
      'id,plan,email\n1,pro,[redacted: personal]\n',
    );
    assert.equal(
      read('dump.sql', "INSERT INTO users (id, plan, email) VALUES (1, 'pro', 'ann');\n"),
      "INSERT INTO users (id, plan, email) VALUES (1, 'pro', '[redacted: personal]');\n",
    );
  });
  it('keeps the rest of the line a secret stands in', () => {
    assert.equal(
      read('a.ts', "connect({ user: 'app', password: 'kitten', port: 5432 }); // see DATABASE.md"),
      "connect({ user: 'app', password: '[redacted: assignment]', port: 5432 }); // see DATABASE.md",
    );
    assert.equal(
      read('a.sh', 'curl -u deploy:kitten-blue https://x.example.com'),
      'curl -u deploy:[redacted: assignment] https://x.example.com',
    );
  });
});

describe('a private key header hides only what can be key text (H2, N159)', () => {
  it('code below a line that checks for the header', () => {
    const code = [
      `  return text.startsWith('${begin(PRIVATE)}');`,
      '}',
      '',
      'export const DAYS = 90;',
      'function rotate() {',
      "  return 'x';",
      '}',
    ];
    assert.deepEqual(read('src/a.ts', code.join('\n')).split('\n').slice(1), code.slice(1));
  });
  it('two constants on two lines, and on one', () => {
    const lines = [
      `const HEAD = '${begin(PRIVATE)}';`,
      `const FOOT = '${end(PRIVATE)}';`,
      `const both = ['${begin(PRIVATE)}', '${end(PRIVATE)}'];`,
      'const WIDTH = 64;',
    ];
    assert.deepEqual(read('src/a.ts', lines.join('\n')).split('\n'), [
      "const HEAD = '[redacted: private-key]';",
      "const FOOT = '[redacted: private-key]';",
      "const both = ['[redacted: private-key]', '[redacted: private-key]'];",
      'const WIDTH = 64;',
    ]);
  });
  it('a line of a key that is written in another alphabet, or holds a mark of its own', () => {
    const odd = [
      `${'MIIE'}vQIBADAN-BgkqhkiG9w0_BAQEFAASCBKcwggSj`,
      `NOTE-FROM-ANN${'MIIE'}vQIBADANBgkqhkiG9w0BAQEFAASC`,
      'aB3-dE5_gH7jK9',
    ];
    for (const l of odd) {
      const out = read(
        'src/a.ts',
        [
          'const key = `',
          begin(PRIVATE),
          KEY_LINES[0],
          l,
          KEY_LINES[1],
          end(PRIVATE),
          '`;',
          'const DAYS = 365;',
        ].join('\n'),
      );
      none(out, [l, ...KEY_LINES]);
      assert.ok(out.endsWith('`;\nconst DAYS = 365;'), out);
      none(read('src/a.ts', [begin(PRIVATE), l, end(PRIVATE)].join('\n')), [l]);
    }
    const between = [
      "  'x-client-version-2',",
      '  parsePkcs8PrivateKeyInfoV2,',
      '  isPrivateKey,',
      '  user-Name_2,',
    ];
    assert.deepEqual(
      read(
        'src/a.ts',
        [`const HEAD = '${begin(PRIVATE)}';`, ...between, `const FOOT = '${end(PRIVATE)}';`].join(
          '\n',
        ),
      )
        .split('\n')
        .slice(1, -1),
      between,
    );
  });
  it('the last line of a key, whatever stands around each line of it', () => {
    const wide = [
      `${'MHcC'}AQEEIIr3m8Zk2Vq9Xw7Tn4Bs6Yd1Hf5Jg0Lc8Pe2Ra7UvoAoGCCqGSM49Aw`,
      'EHoUQDQgAEq7Vn3Zk8Xw2Ts9Bd4Yf6Hg1Jc5Lp0Re7Ua3MiKo8Nb2Vx6Qz9Wt4S',
    ];
    const around: [string, (l: string, i: number) => string][] = [
      ['a call', (l) => `sb.append("${l}\\n");`],
      ['a log', (l, i) => `2024-01-15 10:22:${30 + i} INFO key: ${l}`],
      ['line numbers', (l, i) => `${9 + i} | ${l}`],
      ['HTML', (l) => `${l}<br>`],
      ['XML line ends', (l) => `<v>${l}&#10;</v>`],
      ['a table', (l, i) => `| ${i} | ${l} | key |`],
      ['a shell', (l) => `echo "${l}" >> key.pem`],
    ];
    for (const [name, put] of around) {
      for (const last of [
        'y1Df5Gh7Jk0Lm3Pn8Qr2St6Uv9Wx4Yz1Ab==',
        'Zq81kXw3',
        'QmFz',
        'aB3dE5gH7jK9mNpQ',
      ]) {
        const lines = [begin(PRIVATE), ...wide, last].map((l, i) => put(l, i));
        const out = read(
          'docs/a.txt',
          [...lines, 'const DAYS = 365;', 'const AES256KeySize = 32;'].join('\n'),
        );
        none(out, [...wide, last]);
        assert.ok(out.endsWith('const DAYS = 365;\nconst AES256KeySize = 32;'), `${name}: ${out}`);
      }
    }
  });
  it('code below a whole key', () => {
    const out = read(
      'src/a.ts',
      ['const key = `', begin(PRIVATE), ...KEY_LINES, end(PRIVATE), '`;', 'const DAYS = 365;'].join(
        '\n',
      ),
    ).split('\n');
    assert.deepEqual(out, [
      'const key = `',
      ...Array(5).fill('[redacted: private-key]'),
      '`;',
      'const DAYS = 365;',
    ]);
  });
});

describe('every secret the narrower rules hid is still hidden', () => {
  const names =
    'password dbPassword DB_PASSWORD db.password clientSecret client_secret SECRET_KEY apiKey X-Api-Key accessKey aws_secret_access_key private_key authToken refresh_token gcp_credential auth_pass session_key cache_key routing_key my_key db_pass secret_key_base token.value tokenizer token_url secretName password_file'.split(
      ' ',
    );
  /** Shapes no plain word, number, time or address has. */
  const values = [
    'Kq7Zp2Xv9LmT',
    '9XkQ2mVb7LpR4tWz8NcY',
    '0a1b2c3d4e5f60718293a4b5c6d7e8f9',
    'f81d4fae-7dec-11d0-a765-00a0c91e6bf6',
    'wJalrXUtnFEMI/K7MDENG+bPxRfiCYzz',
    'Tr0ub4dor&3xyz',
    'JBSWY3DPEHPK3PXP7',
    'k3j9x0a7q2m5',
  ];
  const words = [
    'hunter2hunter2',
    'supersecretpassword',
    'AbCdEfGhIjKlMnOpQrSt',
    'my-app-secret',
    'summer-rain-7',
  ];
  const code: [string, (n: string, v: string) => string][] = [
    ['a constant', (n, v) => `const ${n} = "${v}";`],
    ['an object', (n, v) => `  ${n}: '${v}',`],
    ['a quoted key', (n, v) => `  "${n}": "${v}",`],
    ['no quotes', (n, v) => `${n}=${v}`],
    ['an argument', (n, v) => `run(a, { ${n}: "${v}" }, 3)`],
    ['a comment', (n, v) => `// ${n} = ${v}`],
  ];
  const data: [string, (n: string, v: string) => string][] = [
    ['YAML', (n, v) => `  ${n}: ${v}`],
    ['INI', (n, v) => `${n}=${v}`],
    ['JSON', (n, v) => `{"a": 1, "${n}": "${v}", "b": {"c": 2}}`],
    ['TOML', (n, v) => `${n} = "${v}" # note`],
    ['a list', (n, v) => `  - ${n}=${v}`],
  ];
  for (const [form, line] of code) {
    it(`in code, ${form}`, () => {
      for (const n of names)
        for (const v of values)
          assert.ok(!redact(line(n, v)).text.includes(v), `${line(n, v)} is shown`);
    });
  }
  for (const [form, line] of data) {
    it(`in settings, ${form}`, () => {
      // `session_key` and what follows it are mostly names of things, so a plain word is shown there.
      for (const n of names)
        for (const v of [
          ...values,
          ...(names.indexOf(n) < names.indexOf('session_key') ? words : []),
        ])
          assert.ok(!redact(line(n, v), { data: true }).text.includes(v), `${line(n, v)} is shown`);
    });
  }
});

describe('a line of prose', () => {
  const SAID: [string, string][] = [
    ['the password is hunter2 now', 'hunter2'],
    ['use hunter2hunter2 as the db password', 'hunter2hunter2'],
    ['Set the admin password to Winter-2024', 'Winter-2024'],
    ['staging password: tulip', 'tulip'],
    ['Rotate the key\n\npassword: tulip', 'tulip'],
    ['client secret: Zq81kXw3Lm5T', 'Zq81kXw3Lm5T'],
    ['db password = tulip99 for now', 'tulip99'],
    ['PGPASSWORD=tulipbulb psql -h db', 'tulipbulb'],
    ['copy from postgres://app:tulipbulb@db/shop', 'tulipbulb'],
    ['curl -u ann:tulipbulb https://shop.example', 'tulipbulb'],
  ];
  const PLAIN = [
    'Fix password reset flow',
    'Fixed the password: it is now hashed',
    'feat(auth): password: allow 64 chars',
    'Token: bump to 4.2.1',
    'password: required',
    'password: use argon2id',
    'fix token: refresh on expiry',
    'auth token: expires after 45 minutes',
    'tokenLimit = 4000',
    'Add token v2 migration',
    'API key 100 per minute',
    'secret s3 bucket',
    'token 4096 limit',
    'Move password to oauth2-proxy',
    'Rename apiKey to accessKey',
    'secret: rename to signing key',
    'Change password to v2 flow',
    'password to sha256-based hash',
    'Set password to at-least-8 characters',
  ];
  for (const [message, secret] of SAID)
    it(`hides what "${message.split('\n').at(-1)}" gives away`, () => {
      const out = redact(message, { data: 'note' }).text;
      assert.equal(out.includes(secret), false, out);
    });
  it('leaves a message about passwords and tokens as it is', () => {
    assert.deepEqual(
      PLAIN.map((m) => redact(m, { data: 'note' }).text).filter((m, i) => m !== PLAIN[i]),
      [],
    );
  });
});

describe('text that already holds a marker (N163)', () => {
  it('is left as it is, whatever the marker stands in', () => {
    for (const line of [
      'password: [redacted: assignment]',
      "const token = '[redacted: assignment]';",
      'run --password [redacted: assignment] now',
      '-----BEGIN [redacted: private-key]',
      'Authorization: Bearer [redacted: authorization]',
      'url: postgres://[redacted: url-credentials]@db/app',
      'ENV API_TOKEN [redacted: assignment]',
    ]) {
      for (const mode of [false, true, 'shell', 'text'] as const)
        assert.equal(redact(line, { data: mode }).text, line);
    }
  });
});

const lines = (...l: string[]): string => `${l.join('\n')}\n`;
const EC = `EC ${'PRIVATE'} KEY`;
const EC_LINES = [
  `${'MHcC'}AQEEIIr3m8Zk2Vq9Xw7Tn4Bs6Yd1Hf5Jg0Lc8Pe2Ra7UvoAoGCCqGSM49Aw`,
  'EHoUQDQgAEq7Vn3Zk8Xw2Ts9Bd4Yf6Hg1Jc5Lp0Re7Ua3MiKo8Nb2Vx6Qz9Wt4S',
  'y1Df5Gh7Jk0Lm3Pn8Qr2St6Uv9Wx4Yz1Ab==',
];

const FILES: Record<string, string> = {
  // Hidden before the change.
  'config/marks.yaml': lines(
    'host: db.internal',
    'password: "!QAZ2wsx3edc"',
    'replica_password: "@dmin2024tulip"',
    "report_password: '*Winter2024'",
    'mail_password: "%Tulip2024x"',
    'admin_password: "$tr0ngTulip99"',
    'pool: 8',
  ),
  'config/marks.properties': lines(
    'spring.datasource.password=!QAZ2wsx3edc',
    'spring.datasource.pool=8',
  ),
  'src/marks.ts': lines('export const dbPassword = "!QAZ2wsx3EDC4rfv";', 'export const POOL = 8;'),
  'appsettings.json': lines(
    '{',
    '  "JwtSecret": "This is my super secret key for signing tokens",',
    '  "Pool": 8',
    '}',
  ),
  'config/sentence.yaml': lines(
    'signing:',
    '  jwt_secret: "this is a very long secret key that should be at least 32 bytes"',
    '  key_password: "The dog ate my homework"',
    'pool: 8',
  ),
  'config/roles.yaml': lines(
    'read_password: sunflower',
    'existing_password: tulip-garden',
    'hash_secret: tulipgarden',
    'pool: 8',
  ),
  'src/Keys.java': lines(
    'StringBuilder sb = new StringBuilder();',
    `sb.append("-----${'BEGIN'} ${EC}-----\\n");`,
    ...EC_LINES.map((l) => `sb.append("${l}\\n");`),
    `sb.append("-----${'END'} ${EC}-----\\n");`,
  ),
  // Never hidden, and said to be fixed.
  'internal/auth/jwt.go': lines(
    'package auth',
    'var jwtSecret = []byte("tulip2024garden")',
    'const Pool = 8',
  ),
  'src/sign.ts': lines(
    'export const jwtSecret = new TextEncoder().encode("tulip2024garden");',
    'export const webhookSecret = Buffer.from("tulip-garden-secret", "utf8");',
    'export const POOL = 8;',
  ),
  'src/Auth.cs': lines('var secret = Encoding.UTF8.GetBytes("tulip2024garden");', 'var pool = 8;'),
  'src/vault.ts': lines(
    'export const getVaultPassword = () => "Fikodo-2378!";',
    'export const POOL = 8;',
  ),
  'src/report.ts': lines(
    '// To try it, sign in with the password Jasezi-6286+ on staging.',
    'export const POOL = 8;',
  ),
  'db/users.sql': lines(
    'INSERT INTO users (name, password) VALUES',
    "-- the admin's account",
    "('admin', 'tulipred'),",
    "('support', 'gardenrose');",
  ),
  'README.md': lines(
    '# Shop',
    '',
    '- **User:** admin',
    '- **Password:** tulip2024',
    '',
    'Pool size is 8.',
  ),
  'src/seed.ts': lines(
    'export const PASSWORDS = { admin: "tulip2024", support: "garden2025" };',
    'export const POOL = 8;',
  ),
  'config/users.yaml': lines(
    'passwords:',
    '  admin: tulip2024',
    '  support: garden2025',
    'pool: 8',
  ),
  // Not secrets, and readable before the change.
  'data/fx-rates.csv': lines('date,rate', '2024-01-15,1.0823', '2024-02-15,1.0911'),
  'db/seed.sql': lines(
    "INSERT INTO plans (name, credits, starts_on) VALUES ('pro', 5000, '2024-01-15');",
    "INSERT INTO limits (name, max_bytes) VALUES ('upload', 1073741824);",
    "INSERT INTO schema_migrations (version) VALUES ('20240102030405');",
  ),
  'app/Http/Requests/SignUp.php': lines(
    '<?php',
    'return [',
    "  'email' => 'required|email',",
    "  'password' => 'required|string|min:12|confirmed',",
    '];',
  ),
  'src/db.py': lines(
    'def connect(config):',
    '    password = config.get("database", "db_password")',
    '    client_secret = config.get("oauth", "client_secret")',
    '    return password, client_secret',
  ),
  'src/stripe.ts': lines(
    "export const secret = await client.getSecretValue({ SecretId: 'prod/payments/stripe' });",
  ),
  'k8s/orders.yaml': lines(
    'kind: ExternalSecret',
    'spec:',
    '  data:',
    '    - secretKey: ORDERS_DB_PASSWORD',
    '      remoteRef:',
    '        key: prod/orders/db',
  ),
  '.github/workflows/image.yml': lines(
    'steps:',
    '  - uses: docker/build-push-action@v6',
    '    with:',
    '      secrets: |',
    '        NPM_TOKEN=${{ secrets.NPM_TOKEN }}',
  ),
  'docker-compose.yml': lines(
    'services:',
    '  db:',
    '    environment:',
    '      POSTGRES_PASSWORD: ${DB_PASSWORD:?set it in your shell}',
  ),
  'src/i18n/fr.ts': lines("export const fr = { password: 'Mot de passe', secret: 'Clé secrète' };"),
};

describe('secrets and ordinary lines in whole files', () => {
  const shown = (path: string): string => read(path, FILES[path] as string);
  /** The words that are in one of these files as it is kept, although they must not be. */
  const leaks = (paths: string[], words: string[]): void => {
    const found: string[] = [];
    for (const path of paths) {
      const text = shown(path);
      for (const w of words)
        if (text.includes(w)) found.push(`${path}: ${text.split('\n').find((l) => l.includes(w))}`);
    }
    assert.deepEqual(found, []);
  };
  /** The lines that are not kept, although they hold no secret. */
  const lost = (wanted: [path: string, words: string[]][]): void => {
    const missing: string[] = [];
    for (const [path, words] of wanted) {
      const text = shown(path);
      for (const w of words) if (!text.includes(w)) missing.push(`${path}: ${w}`);
    }
    assert.deepEqual(missing, []);
  };

  it('a password that begins with a mark (! @ * % $) is hidden, as it was before', () =>
    leaks(
      ['config/marks.yaml', 'config/marks.properties', 'src/marks.ts'],
      ['QAZ2wsx', 'dmin2024tulip', 'Winter2024', 'Tulip2024x', 'tr0ngTulip99'],
    ));
  it('a signing secret or a passphrase written as a sentence is hidden in settings, as it was before', () =>
    leaks(
      ['appsettings.json', 'config/sentence.yaml'],
      ['super secret key for signing', 'very long secret key', 'ate my homework'],
    ));
  it('a password whose name begins with read, existing or hash is hidden in settings, as it was before', () =>
    leaks(['config/roles.yaml'], ['sunflower', 'tulip-garden', 'tulipgarden']));
  it('the last line of a private key put together call by call is hidden, as it was before', () =>
    leaks(
      ['src/Keys.java'],
      EC_LINES.map((l) => l.slice(0, 20)),
    ));
  it('a signing secret that is turned into bytes on the same line is hidden', () =>
    leaks(
      ['internal/auth/jwt.go', 'src/sign.ts', 'src/Auth.cs'],
      ['tulip2024garden', 'tulip-garden-secret'],
    ));
  it('a password returned by a function, or typed into a sentence, is hidden', () =>
    leaks(['src/vault.ts', 'src/report.ts'], ['Fikodo-2378', 'Jasezi-6286']));
  it('a password in bold in a README is hidden', () => leaks(['README.md'], ['tulip2024']));
  it('several passwords under one name are hidden', () =>
    leaks(['src/seed.ts', 'config/users.yaml'], ['tulip2024', 'garden2025']));
  it('the password column of a seed file is hidden below a comment with an apostrophe', () =>
    leaks(['db/users.sql'], ['tulipred', 'gardenrose']));

  it('dates, sizes, credits and versions in data files are still readable', () =>
    lost([
      ['data/fx-rates.csv', ['2024-01-15,1.0823', '2024-02-15,1.0911']],
      ['db/seed.sql', ["('pro', 5000, ", "'2024-01-15')", '1073741824', '20240102030405']],
    ]));
  it('the rules for a password are still readable', () =>
    lost([['app/Http/Requests/SignUp.php', ['required|string|min:12|confirmed']]]));
  it('the name under which a secret is looked up is still readable', () =>
    lost([
      [
        'src/db.py',
        ['config.get("database", "db_password")', 'config.get("oauth", "client_secret")'],
      ],
      ['src/stripe.ts', ['prod/payments/stripe']],
    ]));
  it('which secret goes where is still readable in Kubernetes and CI files', () =>
    lost([
      ['k8s/orders.yaml', ['secretKey: ORDERS_DB_PASSWORD']],
      ['.github/workflows/image.yml', ['NPM_TOKEN=${{ secrets.NPM_TOKEN }}']],
    ]));
  it('a translated label in source code is still readable', () =>
    lost([['src/i18n/fr.ts', ['Mot de passe', 'Clé secrète']]]));
  it('a variable that has to be set is not presented as one with a hidden value', () => {
    lost([['docker-compose.yml', ['${DB_PASSWORD:?set it in your shell}']]]);
  });
});
