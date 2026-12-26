import { describe, expect, it } from 'vitest';
import { imported } from './testing/recording.ts';
import { syntheticLines } from './testing/syntheticTranscript.ts';
import { givesSecret, showsSecret } from './typedSecrets.ts';

/** Stands for each password here. */
const X = 'mango-river-4417-lamp';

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
    `aws ssm put-parameter --name db --value ${X}`,
    // Its name says it.
    `node tool.mjs --password ${X}`,
    `node tool.mjs --apiToken ${X}`,
    `node tool.mjs --client-secret ${X}`,
    `node tool.mjs --key ${X}`,
    `node tool.mjs --auth me:${X}`,
    `gpg --passphrase ${X} -d a.gpg`,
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
    `echo "me:${X}" | sudo chpasswd`,
    `echo ${X} | npx vercel env add DB`,
    // It stands in what a command runs.
    `bash -c "echo ${X} | sudo -S ls"`,
    `psql -c "ALTER USER me PASSWORD '${X}'"`,
    `mysql -e "CREATE USER me IDENTIFIED BY '${X}'"`,
  ])('is kept without anything but its program: %s', (command) => {
    const session = kept(command, `Not known: ${X}`);
    expect(JSON.stringify([session.events, session.page, session.steps])).not.toContain('mango');
    const [program = ''] = command.split(' ');
    expect(session.page.turns[1]?.asked?.text).toMatch(new RegExp(`^! ${program} `));
  });

  it.each([
    'npm test && docker login registry.test',
    'docker login -u me --password-stdin < token.txt',
    'printf \'%s\' "$TOKEN" | docker login -u me --password-stdin',
    'node tool.mjs --password "$PASSWORD" --token $(cat token.txt)',
    'git commit -m "Add --password and docker login -p to the tool"',
    'git add src/auth-token src/password',
    'pnpm add auth-token react',
    'docker run -p 3000:3000 shop',
    'mongosh --port 27017 -u me -p',
    'npm token create',
    'gh secret set DB_PASSWORD < file',
    'kubectl create secret generic db --from-file=a',
    'git config --global credential.helper store',
    'echo "no secrets" | grep secrets README.md',
    'openssl req -new -key a.pem -out b.csr',
    'sudo ls -lS',
    // The rules for secrets know these, and the rest of the command stays.
    `npx vitest run --token=${X}`,
    `DB_PASSWORD=${X} npm test`,
  ])('is not one like this: %s', (command) => {
    expect(givesSecret(command)).toBe(false);
  });

  it('is found in a time that grows with the length of what was typed', () => {
    const cost = (one: string, times: number) => {
      const command = one.repeat(times);
      const from = process.cpuUsage();
      for (let round = 0; round < 5; round += 1) givesSecret(command);
      const { user, system } = process.cpuUsage(from);
      return user + system;
    };
    for (const one of ['docker login ', 'a -p ', 'echo a|', 'user a ', 'sh "', 'vault login -a ']) {
      cost(one, 2_000);
      const least = (times: number) => Math.min(...[1, 2, 3].map(() => cost(one, times)));
      expect(least(32_000) / least(4_000)).toBeLessThan(30);
    }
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
  ])('is kept without its output: %s', (command) => {
    const { events, page, steps } = kept(command, `db: ${X}`);
    expect(JSON.stringify([events, page, steps])).not.toContain('mango');
    expect(page.turns[1]?.asked?.text).toBe(`! ${command}`);
  });

  it.each(['gpg --verify a.sig', 'npm config get registry', 'git commit -m "Use sops -d here"'])(
    'is not one like this: %s',
    (command) => {
      expect(showsSecret(command)).toBe(false);
    },
  );
});
