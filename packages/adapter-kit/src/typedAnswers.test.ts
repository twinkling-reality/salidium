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
    for (const one of ['a1-', 'aB1', 'codes ', 'value of ', 'Aa', '1a ']) {
      cost(one, 2_000);
      const least = (times: number) => Math.min(...[1, 2, 3].map(() => cost(one, times)));
      expect(least(32_000) / least(4_000)).toBeLessThan(30);
    }
  });
});
