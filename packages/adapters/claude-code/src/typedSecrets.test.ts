import { describe, expect, it } from 'vitest';
import { imported } from './testing/recording.ts';
import { syntheticLines } from './testing/syntheticTranscript.ts';
import { secretsGiven, secretsShown } from './typedSecrets.ts';

/** Stands for each password here. Nothing but its place tells what it is. */
const X = 'mango-river-lamp';
/** And this one looks like a password. */
const Y = 'Mango7river';

/** What a session keeps of a command that the person typed, and of what it printed. */
const kept = (command: string, printed = '') => {
  const { asked, said, typed } = syntheticLines();
  return imported([asked('Set it up'), said('Done.'), ...typed(command, printed), said('OK')]);
};

describe('a command that gives a program a password', () => {
  it.each([
    // Only the program knows that this option is one.
    `docker login -u me -p ${X} registry.test`,
    `docker login \\\n  -u me \\\n  -p "${X}"`,
    `sshpass -p${X} ssh me@db.test`,
    `mongosh -u me -p ${X}`,
    `redis-cli -a ${X} ping`,
    `unzip -P ${X} a.zip`,
    `7z x -p${X} a.7z`,
    `openssl enc -d -aes256 -k ${X} -in a`,
    `openssl enc -d -aes256 -pass pass:${X} -in a`,
    `htpasswd -b users me ${X}`,
    `ldapsearch -D me -w ${X}`,
    `security add-generic-password -a me -s shop -w ${X}`,
    `vault login ${X}`,
    `http -a me:${X} shop.test`,
    `smbclient -U me%${X} //shop.test/a`,
    `rabbitmqctl add_user me ${X}`,
    `ssh-keygen -t ed25519 -N ${X} -f key`,
    `snowsql -a shop -u me -p ${X}`,
    `twine upload -p ${X} dist/*`,
    `mysqladmin -u root password ${X}`,
    `redis-cli AUTH ${X}`,
    `cargo login ${X}`,
    `aws ssm put-parameter --name db --value ${X}`,
    // Its name says it.
    `node tool.mjs --password ${X}`,
    `node tool.mjs --apiToken ${X}`,
    `node tool.mjs --client-secret ${X}`,
    `node tool.mjs --key ${X}`,
    `node tool.mjs --auth me:${X}`,
    `gpg --passphrase ${X} -d a.gpg`,
    `keytool -list -storepass ${X}`,
    `PASS=${X} ./deploy.sh && terraform apply -var="db_password=${X}"`,
    `curl -d '{"user": "me", "password": "${X}"}' https://shop.test`,
    `curl -H "X-Api-Key: ${X}" https://shop.test`,
    `php -r "login(['password' => '${X}']);"`,
    `aws configure set aws_secret_access_key ${X}`,
    `npm config set //registry.test/:_authToken ${X}`,
    `git config --global shop.token ${X}`,
    `set DB_PASSWORD ${X}`,
    // It goes into a store of secrets.
    `gh secret set DB --body ${X}`,
    `kubectl create secret generic db --from-literal=a=${X}`,
    `fly secrets set DB=${X}`,
    // The program reads it.
    `echo ${X} | sudo -S ls`,
    `sudo -S ls <<< ${X}`,
    `printf '%s' '${X}' | tr -d a | docker login -u me --password-stdin`,
    `echo ${X} | npx wrangler secret put DB`,
    `gh auth login --with-token <<EOF\n${X}\nEOF`,
    `printf '${X}\\n${X}\\n' | passwd me`,
    `printf ${X} | docker login -u me --password-stdin`,
    `kinit me <<< ${X}`,
    `echo "me:${X}" | sudo chpasswd`,
    `echo ${X} | npx vercel env add DB`,
    // It stands in what a command runs.
    `bash -c "echo ${X} | sudo -S ls"`,
    `psql -c "ALTER USER me PASSWORD '${X}'"`,
    `mysql -e "CREATE USER me IDENTIFIED BY '${X}'"`,
    `mysql -e "SET PASSWORD FOR 'me'@'%' = PASSWORD('${X}')"`,
    // Nothing but its form tells it.
    `node tool.mjs ${Y}`,
    `STRIPE=${Y} npm run dev`,
    `git remote add shop https://${Y}@shop.test/a.git`,
    `wpa_passphrase HomeNet "${Y}"`,
  ])('is kept without anything but its program: %s', (command) => {
    const session = kept(command, `Not known: ${X}`);
    expect(JSON.stringify([session.events, session.page, session.steps])).not.toMatch(/mango/i);
    const [program = ''] = command.split(' ');
    const words = program.includes('=') ? '! [' : `! ${program} [`;
    expect(session.page.turns[1]?.asked?.text.startsWith(words)).toBe(true);
  });

  it.each([
    'npm test && docker login registry.test',
    'docker login -u me --password-stdin < token.txt',
    'printf \'%s\' "$TOKEN" | docker login -u me --password-stdin',
    'node tool.mjs --password "$PASSWORD" --token $(cat token.txt)',
    'git commit -m "Add --password and docker login -p to the tool"',
    'git add src/auth-token src/password',
    'pnpm add auth-token react',
    'docker run -u me -p 3000:3000 shop',
    'git show 3051ae3f && git switch fix-issue-1234',
    'git rebase --onto 9fceb02d0ae598e95dc970b74767f19372d61af8 main',
    'curl -H "Accept: text/html" https://shop.test/a?page=2',
    'psql -c "ALTER USER me RENAME TO you"',
    'echo "password: see the vault"',
    'node20 scripts/sha256.mjs v2.4.1 2026-12-26',
    'mongosh --port 27017 -u me -p',
    'npm token create',
    'gh secret set DB_PASSWORD < file',
    'kubectl create secret generic db --from-file=a',
    'git config --global credential.helper store',
    'echo "no secrets" | grep secrets README.md',
    'openssl req -new -key a.pem -out b.csr',
    'sudo ls -lS',
    // The rules for secrets know these, and the rest of the command stays.
    'npx vitest run --token=mango-river-4417-lamp',
    `DB_PASSWORD=${X} npm test`,
  ])('is not one like this: %s', (command) => {
    expect(secretsGiven(command)).toBeUndefined();
  });

  it.each([
    [`DB_PASSWORD=${X} npm test`, '! DB_PASSWORD=[SECRET#1] npm test'],
    [`export DB_PASSWORD="${X}"`, '! export DB_PASSWORD="[SECRET#1]"'],
  ])('stays without the value where a setting has it: %s', (command, words) => {
    const { events, page } = kept(command);
    expect(page.turns[1]?.asked?.text).toBe(words);
    expect(JSON.stringify([events, page])).not.toContain('mango');
  });

  it('is found in a time that grows with the length of what was typed', () => {
    const cost = (one: string, times: number, before = '') => {
      const command = before + one.repeat(times);
      const from = process.cpuUsage();
      for (let round = 0; round < 5; round += 1) secretsGiven(command);
      const { user, system } = process.cpuUsage(from);
      return user + system;
    };
    const growth = (one: string, before?: string) => {
      cost(one, 2_000, before);
      const least = (times: number) => Math.min(...[1, 2, 3].map(() => cost(one, times, before)));
      return least(32_000) / least(4_000);
    };
    for (const one of [
      'docker login ',
      'a -p ',
      'echo a|',
      'user a ',
      'sh "',
      'vault login -a ',
      'a;',
    ])
      expect(growth(one)).toBeLessThan(30);
    for (const one of ['-sudo ', '-login ']) expect(growth(one, 'cat <<<x ')).toBeLessThan(30);
  });
});

describe('a command that shows a password', () => {
  it.each([
    'sops -d secrets.yaml',
    'gpg --decrypt a.gpg | head -3',
    'ansible-vault view a.yml',
    'bw get password shop',
    'gh auth status --show-token',
    'npm config get //registry.test/:_authToken',
    'bin/rails credentials:show',
    'terraform output',
    'history | tail -2',
    'supabase status',
  ])('is kept without its output: %s', (command) => {
    const { events, page, steps } = kept(command, `db: ${X}`);
    expect(JSON.stringify([events, page, steps])).not.toContain('mango');
    expect(page.turns[1]?.asked?.text).toBe(`! ${command}`);
  });

  it.each([
    // Its name says it.
    ['jq -r .password config.json', X],
    ['cat token.txt', X],
    ['ls && cat token.txt', X],
    ['find . -name token -exec cat {} +', X],
    ['find . -name token | xargs cat', X],
    ['cd secrets && cat prod', X],
    ['basename $DB_PASSWORD', X],
    ['cat notes.md', `Token: ${Y}\nand more`],
    ['git config --list', `user.name=me\nuser.password=${Y}`],
    // It is all that was printed, and looks like one.
    ['node make.mjs', Y],
  ])('is kept without its output where something says that it is one: %s', (command, printed) => {
    const { events, page, steps } = kept(command, printed);
    expect(JSON.stringify([events, page, steps])).not.toMatch(/mango/i);
    expect(page.turns[1]?.asked?.text).toBe(`! ${command}`);
  });

  it.each(['gpg --verify a.sig', 'npm config get registry', 'git commit -m "Use sops -d here"'])(
    'is not one like this: %s',
    (command) => {
      expect(secretsShown(command, 'shop')).toBeUndefined();
    },
  );

  it.each([
    ['cd shop && git rev-parse HEAD', '9fceb02d0ae598e95dc970b74767f19372d61af8'],
    ['git log --oneline -1', '9fceb02 Hide the token of a request'],
    ['npm test', 'ok 12 - reads the token\nok 13 - total2'],
    ['cat token.test.ts', 'it("reads a token", () => {})'],
    ['ls', 'src\nREADME.md'],
    ['node -v', 'v24.1.0'],
    // The folder, and not a password.
    ['pwd', '/repo/app'],
    ['cd src && pwd', '/repo/app/src'],
    ['echo $PWD', '/repo/app'],
    ['echo "$(pwd)"', '/repo/app'],
    ['echo "from $OLDPWD"', '/repo/app'],
    // The name of a file says nothing of what is told about it.
    ['ls src/auth/token*', 'src/auth/token.ts'],
    ['test -f token.txt; echo $?', '0'],
    ['find . -name token', './src/token'],
    ['grep -c password src/login.ts', '12'],
    ['git describe --tags', 'v1.2.3-4-g4f1c2aa'],
    ['date -u +%Y-%m-%dT%H:%M:%SZ', '2026-12-26T12:26:37Z'],
  ])('is not one by what it printed: %s', (command, printed) => {
    expect(secretsShown(command, printed)).toBeUndefined();
  });
});
