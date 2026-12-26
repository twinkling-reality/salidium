import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { withoutSecrets } from './typedAnswers.ts';

const secretsIn = (...given: Parameters<typeof withoutSecrets>) =>
  withoutSecrets(...given)?.secrets;

describe('the words that a person typed into a question', () => {
  it.each([
    ...['What are the PINs?', 'WLAN PSK', 'Paste the session cookie', 'JWT', 'the pasword'],
    ...['What do I type when sudo asks?', 'How do I unlock the keychain?'],
    ...['Wie lautet das Passwort?', 'Das Kennwort bitte', 'Zugangsdaten?', 'Der geheime Wert?'],
    ...['¿Cuál es la contraseña?', '¿Y la clave?', 'Qual é a senha?', 'A palavra-passe?'],
    ...['Quel est le mot de passe ?', 'Les mots de passe ?', 'Le jeton ?', "La clé d'accès ?"],
    ...["Qual è la parola d'ordine?", 'Wat is het wachtwoord?', 'Vad är lösenordet?'],
    ...['Hva er passordet?', 'Hvad er adgangskoden?', 'Mikä on salasana?', 'Mi a jelszó?'],
    ...['Jakie jest hasło do bazy?', 'Podaj hasła', 'Jaké je heslo?', 'Zadajte heslo', 'Hesla?'],
    ...['Koje je geslo?', 'Koja je lozinka?', 'Која је лозинка?', 'Care este parola?'],
    ...['Veritabanının şifresi nedir?', 'Parolanız?', 'Apa kata sandinya?', 'Mật khẩu là gì?'],
    ...['Какой пароль?', 'Какой ключ?', 'Який пароль?', 'Ποιος είναι ο κωδικός;'],
    ...['ما هي كلمة المرور؟', 'מה הסיסמה?', 'رمز عبور چیست؟', 'पासवर्ड क्या है?', 'รหัสผ่านคืออะไร'],
    ...['密码是什么?', '口令', '密钥', '暗証番号は?', 'パスワードは?', '비밀번호는?', '암호는?'],
  ])('can be a secret behind a question that asks for one: %s', (question) => {
    expect(secretsIn('mango', { question })).toEqual(['mango']);
  });

  it.each(['API', 'Access', 'Private', 'Encryption', 'Signing', 'Master', 'Account', 'License'])(
    'can be one where only the header and the question together ask for it: %s',
    (header) => {
      const question = 'Key for the payment service?';
      for (const words of ['correct horse battery', 'mango', '4711'])
        expect(secretsIn(words, { header, question })?.[0]).toBe(words);
    },
  );

  it('can be one where the agent offered to be given it, or somebody was sent a code', () => {
    const offered = { question: 'How do I connect?', options: [{ label: 'Type the password' }] };
    expect(secretsIn('hunter-2', offered)).toEqual(['hunter-2']);
    expect(secretsIn('hunter-2', { question: 'How do I connect?' })).toBeUndefined();
    expect(secretsIn('4417', { question: 'Which code did you get by SMS?' })).toEqual(['4417']);
  });

  it.each([
    ...['Mango7river', 'xT9vQ2mL8r', 'mango-river-4417-lamp', 'JdDY!uSLCa', 'Sommer2026x9'],
    ...['take Tr0ub4dor3xQz', 'postgres://admin:Mango7river@db.internal/shop', 'pw=(Mango7river)'],
    'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  ])('can be one by their form alone, whatever was asked: %s', (words) => {
    expect(secretsIn(words, { question: 'What now?' })).toBeDefined();
  });

  it.each([
    ...['With a link in a mail', 'postgres16', 'node20-alpine3', 'v2.4.1', 'myAppName', 'shop-123'],
    ...['src/cart/total2.test.ts', '/Users/me/shop/v2', '2026-12-26', 'feature/cart-12', 'http2'],
    ...['https://shop.test/a?page=2', 'claude-opus-5-6', 'example.com:8080', '10.0.0.12', 'es2022'],
  ])('stay where they are the name of a thing: %s', (words) => {
    expect(secretsIn(words, { question: 'What now?' })).toBeUndefined();
    expect(secretsIn(words, { question: 'How many passes?' })).toBeUndefined();
  });

  const COMMIT = 'e8ac0e56664f4ad4894350b8d026b709aabbccdd';
  const TICKET = 'Which ticket is this for?';

  it.each([
    ...[
      'JIRA-4821',
      'eng-4821',
      'JIRA-4821, JIRA-4822 and (ABC-123456).',
      'feature/ABC-1234-login',
    ],
    ...['fix/4821-cart', 'claude/vibrant-perlman-537d9c', '1920x1080', '390x844 and 1920x1080'],
    ...['Qwen2.5-Coder-7B', 'qwen3-235b-a22b', 'gpt-4o-2024-08-06', 'claude-3-5-sonnet-20241022'],
    ...['mistralai/Mixtral-8x7B-Instruct-v0.1', 'v1.2.3-4-g9fceb02', '3.12.0rc1', 'e8ac0e56664f'],
    ...['use e8ac0e56 for it', 'https://shop.test/browse/JIRA-4821'],
  ])('stay where they name what somebody works on: %s', (words) => {
    expect(secretsIn(words, { question: 'What now?' })).toBeUndefined();
    expect(secretsIn(words, { question: TICKET })).toBeUndefined();
    // The same words can be one where something speaks of a secret.
    for (const question of ['Which password?', 'What is the API key?'])
      expect(withoutSecrets(words, { question })?.text).toMatch(/^\[contents suppressed: /);
    expect(secretsIn(`the password is ${words}`, { question: TICKET })).toBeDefined();
  });

  it('stay as the name of a branch or a whole commit id only where somebody asks for one', () => {
    for (const branch of ['cart-4821-login', '4821-fix-cart', 'mango/eng-4821-fix-cart']) {
      expect(secretsIn(branch, { question: 'Which branch?' })).toBeUndefined();
      expect(secretsIn(branch, { question: 'What now?' })).toBeDefined();
    }
    const options = [{ label: 'The last commit' }];
    expect(secretsIn(COMMIT, { question: 'Which revision?' })).toBeUndefined();
    expect(secretsIn(`take ${COMMIT}`, { question: 'From where?', options })).toBeUndefined();
    expect(secretsIn(COMMIT, { question: TICKET })).toBeDefined();
  });

  it('stay as the path of a file, also behind a question that names a secret', () => {
    const question = 'Where should the token file live?';
    for (const path of ['src/auth/session.ts', '~/.config/shop/token.json', '/srv/shop/token2.ts'])
      expect(secretsIn(path, { question })).toBeUndefined();
    for (const words of ['Mango7river/lamp.ts', 'mango/tiger', 'mango.ts', 'mango in src/a.ts'])
      expect(secretsIn(words, { question })).toBeDefined();
  });

  it('stay as such a path only where the question is no question for the secret itself', () => {
    for (const question of [
      ...['Where can I find the password?', 'Which file holds the token?', 'Where is the API key?'],
      ...['Where do the secrets and tokens live?', 'What is the path to the credentials file?'],
      ...['What should the token panel show?', 'Which token.json do you mean?', 'Which color?'],
    ])
      expect(secretsIn('Blue/Horse42.fern', { question })).toBeUndefined();
    // The header only says in a word what the question is about.
    const placed = { header: 'Token', question: 'Where should the token file live?' };
    expect(secretsIn('src/auth/session.ts', placed)).toBeUndefined();
    const found = { header: 'Password', question: 'Where is it?' };
    expect(secretsIn('src/auth/session.ts', found)).toBeUndefined();
    for (const asked of [
      ...[{ question: 'What is the password?' }, { question: 'Wie lautet das Passwort?' }],
      ...[{ header: 'API', question: 'Key for the payment service?' }],
      ...[{ header: 'Password', question: 'What do you want to use?' }],
      ...[{ question: 'What is the password for it, and where should I store it?' }],
      ...[{ question: 'Where is the vault and what is the password?' }],
      ...[{ question: 'What is the token file password?' }, { question: 'What is the PIN?' }],
    ])
      for (const words of ['Blue/Horse42.fern', 'admin/mango.tree'])
        expect(secretsIn(words, asked)).toContain(words);
  });

  it('teach no name of a component or a user, unless somebody asked for a secret or called it one', () => {
    for (const name of ['TokenPanel58', 'qaUser01', 'ProductCard2', 'mango58'])
      for (const question of ['Where should the token live?', 'What is the token panel called?'])
        expect(secretsIn(name, { question })).toEqual([]);
    expect(secretsIn('Blue, like TokenPanel58', { question: 'Which color?' })).not.toContain(
      'TokenPanel58',
    );
    for (const question of ['What is the password?', 'Name and password?'])
      expect(secretsIn('MangoRiver58', { question })).toEqual(['MangoRiver58']);
    for (const words of ['the password is MangoRiver58', 'password: MangoRiver58'])
      expect(secretsIn(words, { question: 'What now?' })).toContain('MangoRiver58');
  });

  it('teach such a name wherever the question asks for the secret itself, whatever else it names', () => {
    for (const question of [
      ...['What is the password for the user named admin?', 'Where can I find the password?'],
      ...['What is the name of the database user and its password?', 'Where is the token?'],
      ...['What is the password of the account called shop?', 'Where do I get the API key?'],
      ...['What is the password for the server where the shop runs?', 'What is the wifi password?'],
      ...['What is the key named STRIPE_SECRET?', 'What do I type into the password field?'],
      ...['What is the password for it, and where should I store it?', 'Wie heißt das Passwort?'],
      'What secret is named DB_PASSWORD in the vault, and what is its value?',
    ])
      expect(secretsIn('shop, MangoRiver58', { question })).toContain('MangoRiver58');
    for (const question of [
      ...['What should the token panel be called?', 'What is the secret called?'],
      ...['Where do we keep the secrets?', 'Who may see the password?', 'Which token test fails?'],
    ])
      expect(secretsIn('qaUser01', { question })).toEqual([]);
  });

  it('teach such a name wherever the person calls it a secret, and not one of something else', () => {
    for (const words of [
      ...['MangoRiver58 is the password', 'the password should be MangoRiver58'],
      ...['password for root: MangoRiver58', 'the token of the bot is MangoRiver58.'],
      ...['MangoRiver58 (password)', 'password "MangoRiver58"', 'pin 42, password MangoRiver58'],
      ...["the password isn't set, take MangoRiver58", 'user qaUser01, password MangoRiver58'],
    ]) {
      const secrets = secretsIn(words, { question: 'What now?' });
      expect(secrets).toContain('MangoRiver58');
      expect(secrets).not.toContain('qaUser01');
    }
    for (const words of [
      ...['reset the password in MangoRiver58', 'the token of MangoRiver58 is gone'],
      ...['the token panel is MangoRiver58', 'move it from token.json, MangoRiver58 reads it'],
    ])
      expect(secretsIn(words, { question: 'What now?' })).not.toContain('MangoRiver58');
  });

  it('are left out where they are made up as passwords, keys and codes are', () => {
    const made = Array.from({ length: 40 }, (_, at) => {
      const hash = createHash('sha256').update(`${at}`);
      const hex = hash.copy().digest('hex');
      const letters = hash.digest('base64url').replace(/[-_]/g, '');
      const [one = '', other = ''] =
        [
          ['Mango', 'river'],
          ['Tiger', 'lamp'],
        ][at % 2] ?? [];
      return [
        ...[`${letters.slice(0, 16)}7aQ`, `${hex.slice(0, 16)}`, hex, `sk-${letters}`],
        ...[`${one}${10 + at}${other}`, `${one}${1200 + at}`, `${one}-${other}-${4400 + at}-Lamp`],
        `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-9x9x`.toUpperCase(),
        `postgres://admin:${one}${10 + at}${other}@db.test/shop`,
      ];
    }).flat();
    expect(new Set(made).size).toBeGreaterThan(300);
    const questions = [TICKET, 'Which branch?', 'Which model?', 'Which commit?', 'What now?'];
    for (const question of questions)
      expect(made.filter((one) => !withoutSecrets(`use ${one} for it`, { question }))).toEqual([]);
  });

  it('teach only what was asked for as a secret, or was made to be random', () => {
    expect(secretsIn('mango-river-4417-lamp', { question: 'What now?' })).toEqual([]);
    expect(secretsIn('xT9vQ2mL8r', { question: 'What now?' })).toEqual(['xT9vQ2mL8r']);
    expect(secretsIn('it is Mango7river', { question: 'Password?' })).toEqual([
      ...['it is Mango7river', 'it', 'is', 'Mango7river'],
    ]);
  });

  it('stay beside a word that looks like a secret, unless it was asked for one', () => {
    const words = 'use Mango7river (from Mango7river99)';
    const mark = '[contents suppressed: these words can be a secret]';
    expect(withoutSecrets(words)?.text).toBe(`use ${mark} (from ${mark})`);
    expect(withoutSecrets(words, { question: 'Which password?' })?.text).toBe(mark);
  });

  it('are read in a time that grows with their length', () => {
    const cost = (one: string, times: number) => {
      const words = one.repeat(times);
      const from = process.cpuUsage();
      for (let round = 0; round < 5; round += 1) withoutSecrets(words, { question: words });
      const { user, system } = process.cpuUsage(from);
      return user + system;
    };
    for (const one of [
      ...['a1-', 'aB1', 'codes ', 'value of ', 'Aa', '1a ', 'a/', 'v1.', 'A-1', 'token '],
      ...['token a', 'gpt-', 'fix/', 'where to ', 'who and ', 'name of the ', 'token and '],
    ]) {
      cost(one, 2_000);
      const least = (times: number) => Math.min(...[1, 2, 3].map(() => cost(one, times)));
      expect(least(32_000) / least(4_000)).toBeLessThan(30);
    }
  });
});
