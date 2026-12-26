import type { CanonicalEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { resultReader, sameEnds } from './facts.ts';
import { redactEvent } from './redactEvent.ts';
import { createRedactor, namesCredential } from './redactText.ts';
import { SUPPRESSED } from './sensitivePaths.ts';
import { withoutSensitiveWrites } from './sensitiveWrites.ts';
import { withoutWrittenValues } from './writtenValues.ts';

const base = {
  sessionId: 'claude-code:s',
  provider: 'claude-code',
  ts: '2026-12-25T00:00:00.000Z',
  tsSource: 'provider',
  source: { provider: 'claude-code', channel: 'transcript' },
  callId: 'c1',
  toolName: 'Bash',
} as const;

type Ended = Parameters<ReturnType<typeof resultReader>>[0];

const ended = (output: string, code = 0) =>
  ({
    ...base,
    id: 'r',
    ...(code
      ? {
          kind: 'tool.failed',
          errorExcerpt: `Exit code ${code}\n${output}`,
          cause: 'error',
          exit: { observation: 'explicit', code },
        }
      : {
          kind: 'tool.completed',
          isError: false,
          result: {
            kind: 'command',
            exit: { observation: 'explicit', code },
            outputExcerpt: output,
            outputChars: output.length,
            truncated: false,
          },
        }),
  }) as unknown as Ended;

/** The command and its result as they are stored one after the other. */
function stored(command: string, result: Ended) {
  const redactor = createRedactor();
  const called = { ...base, id: 'c', kind: 'tool.called', title: 'Run: it' } as const;
  const input = { kind: 'command', command } as const;
  const call = redactEvent({ ...called, input } as CanonicalEvent, redactor).event;
  const kept = call.kind === 'tool.called' && call.input.kind === 'command' ? call.input : input;
  const { event } = redactEvent(result, redactor, {
    commandForCall: () => kept.command,
    inputForCall: () => kept,
    originalForCall: () => command,
  });
  return { command: kept.command, result: event as Ended };
}

const said = (command: string, output: string, code = 0) => {
  const { result } = stored(command, ended(output, code));
  if (result.kind === 'tool.failed') return result.errorExcerpt.replace(/^Exit code \d+\n/, '');
  return result.result.kind === 'command' ? result.result.outputExcerpt : '';
};

const python = `python3 - <<'PY'\ntext = "ROUTE=mango12345"\nopen(".env","a").write(text)\nprint("added", text)\nPY`;

/** One row for each condition of the rule, so that none can go without a red test. */
describe('what is taken out of an output', () => {
  const heredoc = (...lines: string[]) => `cat > .env <<'E'\n${lines.join('\n')}\nE`;
  it.each<[name: string, command: string, output: string, kept: string]>([
    [
      'the known part of another address',
      'echo "DB=postgres://app:mango12345@db:5432/app" >> .env && npm run migrate',
      'error at redis://x:mango12345@cache:6379',
      `error at redis://x:${SUPPRESSED}@cache:6379`,
    ],
    [
      'the parts of a password at a slash',
      'echo "DB_PASSWORD=ab12cd/mangotree" >> .env && ./show',
      'saw mangotree here',
      `saw ${SUPPRESSED} here`,
    ],
    [
      'the longest of several phrases with the same start',
      heredoc('A=four mango', 'B=four mango trees'),
      'it is four mango trees',
      `it is ${SUPPRESSED}`,
    ],
    [
      'a phrase behind a second name',
      heredoc('A=b=two words here'),
      'b=two words here',
      `b=${SUPPRESSED}`,
    ],
    [
      'the new value of a replacement, up to its slash',
      "sed -i '' 's/BANNER=.*/BANNER=two words here/' .env",
      'two words here',
      SUPPRESSED,
    ],
    [
      'a password of six letters',
      'echo "DB_PASSWORD=mangos" >> .env && ./show',
      'with mangos',
      `with ${SUPPRESSED}`,
    ],
    [
      'a password whose name goes on behind that word',
      'echo "DB_PASSWORD_OLD=mangotree" >> .env && ./show',
      'was mangotree',
      `was ${SUPPRESSED}`,
    ],
    [
      'a password with the sign at its end',
      'echo "DB_PASSWORD=mangos" >> .env && ./show',
      'with mangos!',
      `with ${SUPPRESSED}!`,
    ],
    [
      'a password of an ordinary word within an address',
      'echo "DB_PASSWORD=mangotree" >> .env && ./show',
      'at postgres://app:mangotree@db/x',
      `at postgres://app:${SUPPRESSED}@db/x`,
    ],
    [
      'the password of an address, though it is an ordinary word',
      'echo "DB=postgres://app:mangotree@db:5432/shop" >> .env && ./show',
      'with mangotree on db',
      `with ${SUPPRESSED} on db`,
    ],
    [
      'the part of a password that begins like a path',
      'echo "DB_PASSWORD=/quiet/mango77" >> .env && ./show',
      'with mango77',
      `with ${SUPPRESSED}`,
    ],
    [
      'an ordinary value with a sign, whole, behind the name of its setting',
      `printf "PORT=1\\nSTAGE=mango,tree\\n" >> .env && ./show`,
      'STAGE: mango,tree',
      `STAGE: ${SUPPRESSED}`,
    ],
    [
      'a secret made of small letters and a number, also in a longer word',
      'echo "API_TOKEN=mango-local1" >> .env && ./show',
      'x-mango-local1-y',
      `x-${SUPPRESSED}-y`,
    ],
    [
      'an ordinary word behind the name of its setting only',
      'echo "STAGE=mango" >> .env && ./show',
      'STAGE: mango, OTHER: mango',
      `STAGE: ${SUPPRESSED}, OTHER: mango`,
    ],
  ])('%s', (_name, command, output, kept) => {
    expect(withoutWrittenValues(command, output)).toBe(kept);
  });

  it.each<[name: string, command: string, output: string]>([
    ['a word that says nothing', 'echo "DB_PASSWORD=changeme" >> .env', 'please changeme now'],
    [
      'the name of a variable',
      'echo "DB_PASSWORD=$OTHER_VAR" >> .env',
      'missing $OTHER_VAR and ${OTHER_VAR}',
    ],
    ['a word with a variable in it', 'echo "ROUTE=x$OTHER-91a" >> .env', 'missing x$OTHER-91a'],
    [
      'what a command makes',
      'echo "DB_PASSWORD=$(openssl rand -hex 4)" >> .env',
      'ran $(openssl rand -hex 4)',
    ],
    ['the name of a setting', heredoc('MY_SETTING1=x'), 'MY_SETTING1 is unset'],
    [
      'a word of the command that goes nowhere',
      'NOTE="two plain words"; echo "ROUTE=mango12345" > .env',
      'two plain words',
    ],
    [
      'a word that the command still says',
      'echo "SUITE=mango12345" >> .env && npx vitest run mango12345',
      'ran mango12345',
    ],
    [
      'the words of the mark, for a command that was stored before',
      withoutSensitiveWrites('echo "ROUTE=mango12345" >> .env'),
      `it is ${SUPPRESSED}, a sensitive file or credential dump`,
    ],
    ['a short word with a number', 'echo "SITE=mango12" >> .env', 'at mango12'],
    [
      'the name of a project that is the user, the password and the database',
      'echo "DB=postgres://mangotree:mangotree@db:5432/mangotree" >> .env',
      '> mangotree@1.4.2 dev',
    ],
    [
      'the name of a project that is the password and the database',
      'echo "DB=postgres://app:mangotree@db:5432/mangotree?schema=public" >> .env',
      '> mangotree@1.4.2 dev',
    ],
    ['an ordinary word', 'echo "SITE=mangotrees" >> .env', 'at mangotrees'],
  ])('but not %s', (_name, command, output) => {
    expect(withoutWrittenValues(command, output)).toBe(output);
  });
});

describe('what a command wrote into a sensitive file goes from its own output', () => {
  it.each([
    ['a script that says what it added', python, 'added ROUTE=mango12345\n'],
    [
      'an echo with the variable',
      'ROUTE="mango12345"; echo "ROUTE=$ROUTE" >> .env; echo "Set it to $ROUTE."',
      'Set it to mango12345.\n',
    ],
    [
      'a line of a script that node could not run',
      `node -e "require('fs').writeFileSync('.env', 'ROUTE=mango12345'"`,
      `[eval]:1\nrequire('fs').writeFileSync('.env', 'ROUTE=mango12345'\n                            ^^\nSyntaxError: missing ) after argument list\n`,
      1,
    ],
    [
      'a value with spaces',
      'P="four mango trees here"; echo "PHRASE=$P" > .env; echo "PHRASE=$P" | tr -d x',
      'PHRASE=four mango trees here\n',
    ],
    [
      'an ordinary word behind the name of its setting',
      'S=mango; printf "STAGE=%s\\n" "$S" | sed s/x/y/ > .env; node -p "\'STAGE: \' + process.argv[1]" $S',
      'STAGE: mango\n',
    ],
    [
      'an ordinary word that is a password',
      'echo "DB_PASSWORD=mangotree" >> .env && ./bin/show-settings',
      'connected with mangotree\n',
    ],
    [
      'a part of an address',
      'echo "DB=postgres://app:mango12345@db:5432/app" >> .env && npm run migrate',
      'user app, password mango12345\nconnecting to postgres://app:mango12345@db:5432/app\n',
    ],
  ])('%s', (_name, command, output, code = 0) => {
    const text = said(command, output, code);
    expect(text).not.toContain('mango');
    expect(text).toContain(SUPPRESSED);
    expect(text).toContain((output.split('\n')[0] ?? '').split(/[ =:]/)[0]);
  });

  describe('by the name of its setting', () => {
    const isHidden = (name: string, value = 'quietheron') =>
      !said(`echo "${name}=${value}" >> .env && ./show`, `it is ${value}\n`).includes(value);
    const both = (names: string): Array<[name: string]> =>
      names
        .trim()
        .split(/\s+/)
        .map((name) => [name]);

    // The redactor of texts says the same of all of these.
    it.each(
      both(`
        DB_PASS_MAIN ADMIN_PASSWORDS API_KEY_OPENAI PASSWORD_DB SECRETS SMTP_PASSWORD_LIVE TOKEN_GITHUB
        KEYSTORE_PASSWORDS DB_PASSWORT KENNWORT MOT_DE_PASSE CONTRASENA tokenValue PGPASSWORD PGPASS
        DBPASS_LIVE MYSQL_PWD APIKEYS SECRET_KEY_BASE JWT_SECRET_V2 AUTH_TOKEN_CI NPM_TOKEN_RO
        ACCESS_TOKEN_SECRET VAULT_SECRET_ID HASH_SALT_2 CARD_PIN WIFI_PSK SEED_PHRASE GITHUB_PAT DB_CREDS
        GOOGLE_CREDENTIALS_JSON GPG_PASSPHRASE PASSCODES PRIVATE_KEY_PEM SSH_PRIVATE_KEYS
        ENCRYPTION_KEY_CURRENT REFRESH_TOKENS WEBHOOK_SECRET_EU PASSWORD_HASH AUTH_USER
        KEY_FILE_PASSWORD PASS_2 api.key.live auth-token-prod`),
    )('%s holds a secret', (name) => {
      expect([isHidden(name), namesCredential(name, 'quietheron')]).toEqual([true, true]);
    });

    it.each(
      both(`
        KEYBOARD_LAYOUT AUTH_PROVIDER TOKEN_LIMIT MONKEY_BARS PASSENGERS COMPASS COMPASS_HEADING
        BYPASS_CACHE TURKEY HOCKEY_LEAGUE KEYWORDS KEYCLOAK_REALM KEYSTORE_PATH AUTHOR AUTHORITY
        AUTHOR_NAME TOKENIZER PASSIVE_MODE PINO_LEVEL SPIN PINNED_VERSION PATTERN PATH_PREFIX ERROR_CODE
        AUTH_HEADER AUTH_URL AUTH_URI AUTH_TYPE AUTH_ISSUER TOKEN_TTL TOKEN_TTL_SECONDS TOKEN_EXPIRY
        TOKEN_COUNT PASSWORD_POLICY PASSWORD_MIN_LENGTH PASSWORD_FILE SECRET_NAME SECRETS_PATH KEY_PREFIX
        API_KEY_HEADER MASTER_KEY_ID`),
    )('%s holds none', (name) => {
      expect([isHidden(name), namesCredential(name, 'quietheron')]).toEqual([false, false]);
    });

    // In any text the name is asked only for its end, and one more word there may as well stand for
    // the place where the secret is used. Here it is a setting, of which each part says something.
    it.each<[name: string, isSecret: boolean, why: string]>([
      ['TOKEN_LIMIT_MAX', false, 'a part in the middle says that it is a limit'],
      ['PASSWORD_FILE_OLD', false, 'a part in the middle says that it is a file'],
      ['AUTH_PROVIDER_MAIN', false, 'a part in the middle says that it is a provider'],
      ['tokenLimit', false, 'a capital begins a part'],
      ['passwordFile', false, 'a capital begins a part'],
      ['apiKeyOpenai', true, 'a capital begins a part'],
    ])('%s is read by its parts', (name, isSecret) => {
      expect([isHidden(name), namesCredential(name, 'quietheron')]).toEqual([isSecret, !isSecret]);
    });

    it.each(
      both(`
        AUTH_DOMAIN AUTH_ROLE AUTH_REALM AUTH_STRATEGY OAUTH_CLIENT TOKEN_KIND KEY_COLUMN
        PASS_THROUGH PIN_COLOR CODE_OWNER SEED_LOCALE PROMO_CODE PASSAGE SECRETARY`),
    )('%s holds an ordinary word, and a password all the same', (name) => {
      expect([isHidden(name), isHidden(name, 'xK9mQ2')]).toEqual([false, true]);
    });

    it.each([
      ['AUTH_DOMAIN', 'accounts.example.com'],
      ['AUTH_CALLBACK', '/signed/in'],
      ['AUTH_ROLES', 'editor,viewer'],
    ])('%s=%s, whose value is made of ordinary words', (name, value) => {
      expect(isHidden(name, value)).toBe(false);
    });

    it.each(both('OWNER_PASSWORD CLIENT_SECRET ROLE_TOKEN PASSAGE_KEY PROMO_CODE_SECRET'))(
      '%s holds a secret, whatever stands before the word for it',
      (name) => {
        expect(isHidden(name)).toBe(true);
      },
    );

    it.each([
      ['MAX_TOKENS', '200000'],
      ['MAX_TOKENS_PER_REQUEST', '200000'],
      ['maxTokens', '200000'],
      ['AUTH_GUARD', 'enabled'],
    ])('a number of tokens and a switch are none: %s=%s', (name, value) => {
      expect(isHidden(name, value)).toBe(false);
    });

    it('a number is one behind the name of a secret', () => {
      expect(isHidden('LOGIN_PIN_MAIN', '492817')).toBe(true);
    });

    it.each([
      'P=quietheron; echo "DB_PASSWORD=$P" >> .env',
      'export P="quietheron"\necho "PORT=3000 DB_PASSWORD=${P}" | tr " " "\\n" >> .env',
      'P=quietheron\ncat > .env <<EOF\nPORT=3000\nDB_PASSWORD=$P\nEOF',
      'put() { echo "$1=$2" >> .env; }; put PORT 3000; put DB_PASSWORD quietheron',
      "printf '%s=%s\\n' PORT 3000 DB_PASSWORD quietheron >> .env",
      'P=quietheron; printf "%s=%s\\n" DB_PASSWORD "$P" >> .env',
      'declare -A E=([DB_PASSWORD]=quietheron); for k in "${!E[@]}"; do echo "$k=${E[$k]}"; done > .env',
      `python3 - <<'PY'\np = "quietheron"\nopen(".env","a").write("DB_PASSWORD=" + p + "\\n")\nPY`,
      `python3 - <<'PY'\np = "quietheron"\nopen(".env","a").write(f"DB_PASSWORD={p}\\n")\nPY`,
      `ruby -e 'p = "quietheron"; File.write(".env", "DB_PASSWORD=#{p}")'`,
      `node -e 'const p = "quietheron"; require("fs").writeFileSync(".env", \`DB_PASSWORD=\${p}\`)'`,
    ])('counts also where the value reaches it by another way: %s', (command) => {
      expect(said(`${command}\n./show`, 'login quietheron ok')).toBe(`login ${SUPPRESSED} ok`);
    });

    it.each([
      'A=quietheron; P=mango77x; printf "APP=%s\\nDB_PASSWORD=%s\\n" "$A" "$P" >> .env',
      'A=quietheron; P=mango77x; echo "APP=$A" >> .env; echo "DB_PASSWORD=$P" >> .env',
      'put() { echo "$1=$2" >> .env; }; put DB_PASSWORD mango77x; put APP quietheron',
      "cat > .env <<'EOF'\n# TOKEN quietheron\nDB_PASSWORD=mango77x\nEOF",
      'A=quietheron; echo "APP_SECRET=$A-mango77x" >> .env',
      'A=quietheron; echo "SSH_KEY=${A}/id_rsa" >> .env',
    ])('and no other word does: %s', (command) => {
      expect(said(`${command}\n./show`, 'login quietheron ok')).toBe('login quietheron ok');
    });

    it.each([
      'K=(MANGO7X2Q9 HERON4K8W1); printf "%s\\n" "${K[@]}" > .env',
      'put() { echo "$1 # $2" >> .env; }; put MANGO7X2Q9 HERON4K8W1',
      "printf '%s %s\\n' MANGO7X2Q9 HERON4K8W1 >> .env",
    ])('and a value before another one is no name: %s', (command) => {
      const output = 'uses MANGO7X2Q9 and HERON4K8W1';
      expect(said(`${command}\n./show`, output)).not.toMatch(/MANGO|HERON/);
    });

    it('the ordinary words of an address are none, and its password is', () => {
      const command =
        'echo "OAUTH_MAIN=https://shop:quietheron@login.example.com/callback" >> .env';
      const output = 'the callback of login.example.com with quietheron';
      expect(said(command, output)).toBe(`the callback of login.example.com with ${SUPPRESSED}`);
    });
  });

  it.each([
    ['PGPASSWORD=mango12345XY ./migrate', 'login with mango12345XY ok'],
    ['curl -H "Authorization: Bearer mango12345XY" localhost:3000', 'token mango12345XY ok'],
    ['psql "postgres://app:mango12345XY@db/x" -c "select 1"', 'password mango12345XY ok'],
  ])('a password that the same command uses a second time: %s', (use, output) => {
    const command = `echo "DB_PASSWORD=mango12345XY" >> .env && ${use}`;
    expect(stored(command, ended(output)).command).not.toContain('mango');
    expect(said(command, output)).not.toContain('mango');
  });

  it.each([
    'xK9#mango$vL5!',
    'mango3;kL9q',
    'pa(mango)Wq71',
    'k9{mango}77x',
    'Tr0ub4dor|mango',
    'a,b,mango',
    'x<y>mango',
  ])('a password with signs that no word holds: %s', (password) => {
    for (const command of [
      `cat > .env <<'EOF'\nDB_PASSWORD=${password}\nEOF\n./bin/show`,
      `echo 'DB_PASSWORD=${password}' >> .env; ./bin/show`,
      `python3 -c "open('.env', 'a').write('DB_PASSWORD=${password}')"`,
    ])
      expect(said(command, `now using ${password}\n`)).toBe(`now using ${SUPPRESSED}\n`);
  });

  it('a password of which the shell replaced a part', () => {
    const command = 'echo "DB_PASSWORD=xK9#mango27$vL5!" >> .env; ./bin/show';
    expect(said(command, 'now using xK9#mango27!\n')).not.toContain('mango');
  });

  const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
  const inDoubleQuotes = (text: string) => `"${text.replace(/[\\"$`]/g, '\\$&')}"`;

  const inHtml = (text: string) =>
    text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

  it.each<[name: string, write: (password: string) => string]>([
    ['an echo', (p) => `echo ${quoted(`DB_PASSWORD=${p}`)} >> .env`],
    ['an echo in double quotes', (p) => `echo ${inDoubleQuotes(`DB_PASSWORD=${p}`)} >> .env`],
    ['a here-document', (p) => `cat > .env <<'E'\nDB_PASSWORD=${p}\nPORT=3000\nE`],
    ['printf, which has the value apart', (p) => `printf 'DB_PASSWORD=%s\\n' ${quoted(p)} >> .env`],
    ['printf, name and value apart', (p) => `printf '%s=%s\\n' DB_PASSWORD ${quoted(p)} >> .env`],
    ['a variable', (p) => `P=${quoted(p)}; echo "DB_PASSWORD=$P" >> .env`],
    ['a function', (p) => `put() { echo "$1=$2" >> .env; }; put DB_PASSWORD ${quoted(p)}`],
    ['sed', (p) => `sed ${quoted(`s~^DB_PASSWORD=.*~DB_PASSWORD=${p}~g`)} a.txt > .env`],
    ['sed, the value alone', (p) => `sed ${quoted(`s~changeme~${p}~`)} a.txt > .env`],
    [
      'sed, behind the sign of the setting',
      (p) => `sed ${quoted(`/^DB_PASSWORD=/s~=.*~=${p}~`)} a.txt > .env`,
    ],
    [
      'an echo with quotes of its own that end nowhere',
      (p) => `echo ${quoted(`DB_PASSWORD="${p}"`)} >> .env`,
    ],
    [
      'python',
      (p) =>
        `python3 - <<'E'\np = ${JSON.stringify(p)}\nopen(".env", "a").write(f"DB_PASSWORD={p}")\nE`,
    ],
    ['an address', (p) => `echo ${quoted(`DB=postgres://app:${p}@db:5432/shop`)} >> .env`],
    [
      'an address with its signs as numbers',
      (p) => `echo ${quoted(`DB=postgres://app:${encodeURIComponent(p)}@db:5432/shop`)} >> .env`,
    ],
    [
      'JSON',
      (p) => `cat > credentials.json <<'E'\n${JSON.stringify({ user: 'app', password: p })}\nE`,
    ],
    [
      'JSON in double quotes',
      (p) => `echo ${inDoubleQuotes(JSON.stringify({ password: p }))} > credentials.json`,
    ],
    ['YAML', (p) => `cat > secrets.yml <<'E'\ndb:\n  password: '${p.replaceAll("'", "''")}'\nE`],
    ['YAML without quotes', (p) => `cat > secrets.yml <<'E'\ndb:\n  password: ${p}\nE`],
  ])('no half of a password stays that %s writes, whatever sign it holds', (name, write) => {
    const outputs = (p: string) => [
      `now using ${p}\n`,
      `connecting with { host: 'db', user: 'app', password: '${p}' }\n`,
      `${JSON.stringify({ level: 'info', message: `login with ${p} failed` })}\n`,
      `db:\n  password: ${p}\n`,
      `DB_PASSWORD=${p}\nPORT=3000\n`,
      `connecting to postgres://app:${p}@db:5432/shop\n`,
      `connecting to postgres://app:${encodeURIComponent(p)}@db:5432/shop\n`,
      `GET /login?p=${encodeURIComponent(p)} 401\n`,
      `+ mysql ${quoted(`-p${p}`)}\n`,
      `ALTER USER app PASSWORD '${p.replaceAll("'", "''")}';\n`,
      `login('app', '${p.replace(/['\\]/g, '\\$&')}')\n`,
      `<b>${inHtml(p)}</b>\n`,
      `<b>${inHtml(p).replaceAll('"', '&quot;').replaceAll("'", '&#39;')}</b>\n`,
    ];
    const shown: string[] = [];
    for (const sign of ' !"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~') {
      if (name.startsWith('sed') && sign === '~') continue;
      // Each half is too short to be known as a word of its own.
      const password = `Kq2m${sign}V9bT`;
      for (const output of outputs(password)) {
        const text = said(`${write(password)}; ./bin/show`, output);
        if (/Kq2m|V9bT/.test(text)) shown.push(`${sign} in ${text}`);
      }
    }
    expect(shown).toEqual([]);
  });

  const inPython = (script: string) => `python3 - <<'PY'\n${script}\nPY\n./bin/show`;

  it.each<[name: string, write: (password: string) => string]>([
    [
      'a dictionary',
      (p) => inPython(`json.dump({"DB_PASSWORD": "${p}"}, open("credentials.json", "w"))`),
    ],
    [
      'the environment of a script',
      (p) =>
        inPython(
          `os.environ["DB_PASSWORD"] = "${p}"\nopen(".env", "w").write("A=" + os.environ["DB_PASSWORD"])`,
        ),
    ],
    [
      'a pair in a list',
      (p) =>
        inPython(
          `for k, v in [("DB_PASSWORD", "${p}")]:\n    open(".env", "a").write(f"{k}={v}\\n")`,
        ),
    ],
    [
      'an object',
      (p) =>
        `node -e 'fs.writeFileSync("credentials.json", JSON.stringify({ dbPassword: "${p}" }))'; ./bin/show`,
    ],
    [
      'a hash',
      (p) => `ruby -e 'File.write("credentials.json", {"password" => "${p}"}.to_json)'; ./bin/show`,
    ],
    ['a variable', (p) => `P=${p}; echo "DB_PASSWORD=$P" >> .env; ./bin/show`],
    [
      'an argument of a function',
      (p) => `put() { echo "$1=$2" >> .env; }; put DB_PASSWORD ${p}; ./bin/show`,
    ],
    [
      'a list of names',
      (p) =>
        `declare -A c; c[DB_PASSWORD]=${p}; for k in "\${!c[@]}"; do echo "$k=\${c[$k]}" >> .env; done; ./bin/show`,
    ],
  ])('no secret stays that looks like a file or a number: %s', (_name, write) => {
    for (const password of ['hunter2.txt', 'pass/word/9x', '482913']) {
      const { command, result } = stored(write(password), ended(`saved ${password} now\n`));
      expect(command + JSON.stringify(result), command).not.toContain(password);
    }
  });

  it('the file that a script writes keeps its name, also where a word for a secret holds it', () => {
    for (const command of [
      inPython(
        'credentials = "draft.txt"\nopen(credentials, "w").write("ROUTE=mango12345")\nos.replace(credentials, ".env")',
      ),
      `node -e 'const credentials = "draft.txt"; fs.writeFileSync(credentials, "ROUTE=mango12345"); fs.renameSync(credentials, ".env")'`,
    ])
      expect(withoutSensitiveWrites(command)).toBe(command.replace('mango12345', SUPPRESSED));
  });

  it('and so do the names of settings in a script, and a switch', () => {
    const script = `key = "PORT"\nauth = "true"\nopen(".env", "a").write(key + "=3000")`;
    const kept = withoutSensitiveWrites(inPython(script));
    expect(kept).toBe(inPython(script.replace('=3000', SUPPRESSED)));
  });

  it('nor one without a name that is written with its quotes set apart', () => {
    const command = inPython(`open(".env", "w").write("Kq2m\\"V9bT;z1")`);
    expect(said(command, 'it is Kq2m"V9bT;z1\n')).toBe(`it is ${SUPPRESSED}\n`);
  });

  it('nor that there are two where one stands behind the other', () => {
    const command = `printf 'A=xK9mQ2wL4\\nB=pT7vR4nZ8\\n' >> .env; ./bin/show`;
    expect(said(command, 'both: xK9mQ2wL4pT7vR4nZ8\n')).toBe(`both: ${SUPPRESSED}\n`);
  });

  it('nor one that a page shows with some of its signs as names', () => {
    const command = `echo 'DB_PASSWORD=Kq2m&V9"bT5x' >> .env; ./bin/show`;
    expect(said(command, 'it is Kq2m&amp;V9"bT5x\n')).toBe(`it is ${SUPPRESSED}\n`);
  });

  it.each(['"', "'", '`', '\\'])('nor what stands before a %s, where a program stops', (sign) => {
    const command = `echo ${quoted(`DB_PASSWORD=Kq2m;V9bT${sign}xY4`)} >> .env; ./bin/show`;
    expect(said(command, 'unknown word near Kq2m;V9bT\n')).not.toMatch(/Kq2m|V9bT/);
  });

  it.each([
    [
      'a password behind a name that was written',
      'echo "LOGIN=Xq7m24Lp" >> .env',
      'https://Xq7m24Lp:pw123x@example.com/a',
      'pw123x',
    ],
    [
      'the rest of a password of which a part was written',
      'echo "ROUTE=bT4xLp8N" >> .env',
      "connecting with { password: 'Kq2mV9;bT4xLp8N' }",
      'Kq2mV9',
    ],
    [
      'what was written around a secret',
      'echo "NOTE=the token=Zk3Jq8Wn5Rt2 of the tall herons" >> .env',
      'it says the token=Zk3Jq8Wn5Rt2 of the tall herons',
      'herons',
    ],
  ])('nor %s, which one of the two rules alone would hide', (_name, command, output, hidden) => {
    expect(said(`${command}; ./bin/show`, output)).not.toContain(hidden);
  });

  it.each([
    '\u001b[32mmango7x0001Lark\u001b[0m',
    '**mango7x0001Lark**',
    '\u201cmango7x0001Lark\u201d',
    'mango7x0001Lark\u2026',
    'mango7x0001Lark%',
    'mango7x0001Lark.log',
    'app-mango7x0001Lark-latest',
    'x_mango7x0001Lark',
    'set mango7x0001Larkdone',
  ])('a value with a sign or a colour right beside it: %j', (output) => {
    const command = 'R="mango7x0001Lark"; echo "REGION=$R" >> .env; ./bin/show';
    expect(said(command, output)).not.toContain('mango');
  });

  it.each([
    ['AUTH_PROVIDER=google', 'src/auth/google/login.test.ts > google login'],
    ['REDIS_KEY_PREFIX=orders', 'src/orders/list.test.ts > orders'],
    ['SSL_KEY_PATH=./certs/server/local.pem', 'src/server/certs.test.ts > server'],
    ['JWT_KEY=./config/keys/jwt-public.pem', 'src/config/load.test.ts > config'],
    ['KEYBOARD_THEME=compact', 'src/compact/menu.test.ts > compact menu'],
    ['AUTHOR_NAME=glenda', 'src/glenda.test.ts > glenda'],
  ])('but not an ordinary word whose setting is no secret: %s', (setting, name) => {
    const output = ` FAIL  ${name}\n      Tests  1 failed | 8 passed (9)\n`;
    expect(said(`echo "${setting}" >> .env && npx vitest run`, output, 1)).toBe(output);
  });

  it('nor a name that other names are made of', () => {
    const output = ' Container shop-local1-db-1   Started  0.4s\n';
    expect(
      said('echo "COMPOSE_PROJECT_NAME=shop-local1" > .env && docker compose up', output),
    ).toBe(output);
  });

  it('however many values are written', () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `TEXT_${i}=the mango tree number ${i}`);
    const command = `cat > .env <<'EOF'\n${lines.join('\n')}\nEOF\n./bin/show`;
    expect(said(command, 'first the mango tree number 77, then done\n')).toBe(
      `first ${SUPPRESSED}, then done\n`,
    );
  });

  it('in a time that grows with its length, also with many signs at the end of a word', () => {
    const command = 'echo "DB_PASSWORD=mango12345XY" >> .env; ./bin/show';
    const from = process.threadCpuUsage();
    withoutWrittenValues(command, `${'.'.repeat(60_000)}a`);
    const { user, system } = process.threadCpuUsage(from);
    expect((user + system) / 1000).toBeLessThan(500);
  });

  it('and with the number of passwords, also where all of them begin alike', () => {
    const time = (count: number) => {
      const all = Array.from({ length: count }, (_, i) => `postgres://shop:p${i}Xq7@db/shop`);
      const command = `cat > .env <<'EOF'\n${all.map((one, i) => `DB_${i}=${one}`).join('\n')}\nEOF`;
      const from = process.threadCpuUsage();
      expect(withoutWrittenValues(command, all.join('\n'))).not.toContain('Xq7');
      const { user, system } = process.threadCpuUsage(from);
      return user + system;
    };
    time(500);
    // Eight times as many: eight times the time, and sixty times where each asks all others.
    expect(Math.min(time(16_000), time(16_000)) / time(2_000)).toBeLessThan(24);
  });

  it('and with the number of signs that `sed` could have between its texts', () => {
    const time = (count: number) => {
      // No two of them are the same, so each one is looked for up to the end.
      const signs = Array.from({ length: count }, (_, i) => `s${String.fromCharCode(0x4e00 + i)}a`);
      const command = `cat > .env <<'EOF'\nA=${signs.join(' ')}\nEOF`;
      const from = process.threadCpuUsage();
      withoutWrittenValues(command, 'ok');
      const { user, system } = process.threadCpuUsage(from);
      return (user + system) / 1000;
    };
    time(100);
    expect(time(20_000) / Math.max(time(2_500), 20)).toBeLessThan(20);
  });

  it.each([
    [
      'echo "NODE_ENV=production" >> .env && npx vite build',
      'vite v7.1.2 building for production...\n✓ built in 1.20s\n',
    ],
    [
      'echo "PORT=3000" > .env && npm run dev',
      '> dev\n> vite\n\nLocal: http://localhost:3000/\nready in 210 ms\n',
    ],
    [
      'echo "DATABASE_URL=postgres://localhost:5432/shop" >> .env.test && npm run migrate',
      'Applied 3 migrations to postgres://localhost:5432/shop\n',
    ],
    [
      'echo "MODEL=claude-haiku-4-5-20251001" >> .env && node ask.mjs',
      'asking claude-haiku-4-5-20251001 for an answer\n',
    ],
    [
      'printf "API_KEY=\\n" >> .env.example && git add .env.example && git status --short',
      'A  .env.example\n',
    ],
    ['cp .env.example .env && npm ci', 'added 412 packages in 9s\n'],
    [
      "printf 'MAX_TOKENS=8192\\nTHEME=keyboard\\n' >> .env; npx vitest run",
      "expected 'keyboard' to be 'ok'\n",
    ],
    [
      "printf 'DB_PASSWORD=mango77x\\nTHEME=keyboard\\n' >> .env; npx vitest run",
      "expected 'keyboard' to be 'ok'\n",
    ],
    [
      "echo 'DB_PASSWORD=mango77x # of the keyboard page' >> .env; npx vitest run",
      "expected 'keyboard' to be 'ok'\n",
    ],
    ['echo "ROUTE=mango12345" >> notes.md; cat notes.md', 'ROUTE=mango12345\n'],
  ])('%s keeps an output that says nothing of it', (command, output) => {
    expect(said(command, output)).toBe(output);
  });

  it('also where it stands in the name of a check, and the check keeps its result', () => {
    const command =
      'echo "SUITE=src/mango12345.test.ts" >> .env && npx vitest run src/mango12345.test.ts';
    const output =
      ' ✓ src/mango12345.test.ts (3 tests) 4ms\n\n Test Files  1 passed (1)\n      Tests  3 passed (3)\n';
    expect(said(command, output)).toBe(output);
  });

  it('and where a long value is the count of a check, the count goes and the result stays', () => {
    const command = `echo "PIN=48213377" >> .env && npx vitest run`;
    const output = ' Test Files  1 passed (1)\n      Tests  48213377 passed (48213377)\n';
    const { command: kept, result } = stored(command, ended(output));
    expect(JSON.stringify(result)).not.toContain('48213377');
    const [before, after] = [resultReader(command)(ended(output)), resultReader(kept)(result)];
    expect(sameEnds(before, after)).toBe(true);
    expect(after[0]).toMatchObject({ outcome: 'pass', counts: undefined });
  });

  // What the `sed` of a Mac printed for these, which cuts the script behind some twenty letters.
  it.each([
    [
      "sed -i '' 's/^PIN=.*/PIN=mango-Zx7qwerty/route/' .env",
      `sed: 1: "s/^PIN=.*/PIN=mango-Zx7 ...": bad flag in substitute command: 'r'`,
    ],
    [
      "sed -i '' 's/^PIN=.*/PIN=ma/n/' .env",
      `sed: 1: "s/^PIN=.*/PIN=ma/n/\n": bad flag in substitute command: 'n'`,
    ],
  ])('nor is it in what `sed` repeats of a script that it cannot read: %s', (command, output) => {
    const { result } = stored(command, ended(output, 1));
    const text = JSON.stringify(result);
    expect(text).not.toMatch(/mango|PIN/);
    expect(text).toMatch(/bad flag in substitute command/);
    // A project keeps what `sed` says of its own files.
    const own = command.replace('.env', 'a.txt');
    expect(JSON.stringify(stored(own, ended(output, 1)).result)).toContain('PIN=ma');
  });
});
