import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CanonicalEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { madeUpCommand } from '../testing/madeUpCommands.ts';
import { KNOWN_FAULTS } from '../testing/shell/knownFaults.ts';
import { MADE, RUN } from '../testing/shell/printedCases.ts';
import { everyForm, makeCommands, misleading } from '../testing/shell/shellCommands.ts';
import { writtenCommands } from '../testing/writtenCommands.ts';
import { factsOfCommand, sameFacts } from './facts.ts';
import { KnownValues } from './knownValues.ts';
import { redactEvent } from './redactEvent.ts';
import { createRedactor } from './redactText.ts';

const base = {
  id: 'a',
  sessionId: 'claude-code:a',
  ts: '2026-01-01T00:00:00.000Z',
  source: { provider: 'claude-code', channel: 'transcript' },
};

/** Stands for each password. Nothing but its place tells what it is. */
const X = 'mango-river-lamp';

/** What is stored of a command that the agent ran. */
function stored(command: string, redactor = createRedactor(0, new KnownValues())): string {
  const { event } = redactEvent(
    {
      ...base,
      kind: 'tool.called',
      callId: 'c',
      toolName: 'Bash',
      title: `Run: ${command.split('\n')[0]}`,
      input: { kind: 'command', command },
    } as unknown as CanonicalEvent,
    redactor,
  );
  if (event.kind !== 'tool.called' || event.input.kind !== 'command') return '';
  // The title is the begin of the same words.
  const said = event.title.replace(/^Run: |…$/g, '');
  return event.input.command.startsWith(said) ? event.input.command : event.title;
}

/** Each with an `X` where the password stands. */
const GIVES = [
  // Only the program knows that this word is one.
  'docker login -u me -p X registry.test',
  'docker login \\\n  -u me \\\n  -p "X"',
  "docker login -u me -p='X' registry.test",
  'helm registry login registry.test -u me -p X',
  'az login --service-principal -u me -p X --tenant shop',
  'python3 -m twine upload -u me -p X dist/*',
  'sshpass -pX ssh me@db.test',
  'sshpass -v -p X scp -P 2222 a.txt me@db.test:',
  'mongosh -u me -p X',
  'cypher-shell -u me -p X "MATCH (n) RETURN n"',
  'redis-cli -h db.test -a X ping',
  'redis-cli AUTH X',
  'redis-cli AUTH me X',
  'unzip -P X a.zip',
  'zip -rP X a.zip src',
  '7z x -pX a.7z',
  'openssl enc -d -aes256 -k X -in a',
  'openssl pkcs12 -export -in a.crt -passin pass:X -passout "pass:X" -out a.p12',
  'htpasswd -b users me X',
  'htpasswd -bnBC 10 "" X',
  'ldapsearch -x -D me -w X -b dc=shop',
  'security add-generic-password -a me -s shop -w X',
  'security unlock-keychain -p X build.keychain',
  'security set-key-partition-list -S apple-tool: -s -k X build.keychain',
  'security import a.p12 -k build.keychain -P X -T /usr/bin/codesign',
  'vault login X',
  'vault login -method token X',
  'apksigner sign --ks a.jks --ks-pass pass:X --key-pass pass:X app.apk',
  'vault login -method=token token=X',
  'http -a me:X shop.test',
  'smbclient -U me%X //shop.test/a',
  'rabbitmqctl add_user me X',
  "ssh-keygen -t ed25519 -N 'X' -f key",
  'mysqladmin -u root password X',
  'nmcli dev wifi connect HomeNet password X',
  'cargo login X',
  'ngrok config add-authtoken X',
  'aws ssm put-parameter --name db --value X --type SecureString',
  'aws secretsmanager create-secret --name db --secret-string X',
  // Its name says it.
  'node tool.mjs --password X',
  'node tool.mjs --password="X"',
  'node tool.mjs --apiToken X --verbose',
  'node tool.mjs --client-secret X',
  'node tool.mjs --auth me:X',
  'gpg --passphrase X -d a.gpg',
  'keytool -list -storepass X',
  'terraform apply -var="db_password=X"',
  'docker run -e POSTGRES_PASSWORD=X postgres:16',
  'vault kv put secret/db password=X',
  'aws configure set aws_secret_access_key X',
  'npm config set //registry.test/:_authToken X',
  'git config --global shop.token X',
  // It goes into a store of secrets.
  'gh secret set DB --body X',
  'gh secret set DB -b"X"'.replace('-b"', '-b "'),
  'kubectl create secret generic db --from-literal=a=X --from-literal=b="X"',
  'fly secrets set DB=X',
  // The program reads it.
  'echo X | sudo -S ls',
  'echo "X" | sudo -u me -S ls',
  'echo X | sudo -S grep shop /etc/hosts',
  'sudo -S ls <<< X',
  "printf '%s' 'X' | tr -d a | docker login -u me --password-stdin",
  'echo X | npx wrangler secret put DB',
  'gh auth login --with-token <<EOF\nX\nEOF',
  "printf 'X\\nX\\n' | passwd me",
  'kinit me <<< "X"',
  'echo "me:X" | sudo chpasswd',
  'echo X | npx vercel env add DB production',
  'echo "DB=X" | fly secrets import',
  // It stands in what a command runs.
  'bash -c "echo X | sudo -S ls"',
  'bash -lc \'docker login -u me -p "X"\'',
  'bash -c "docker login -u me -p \\"X\\" && npm test"',
  'ssh db.test "mysqladmin password X"',
  'ssh -p 2222 db.test mysqladmin password X',
  'docker exec -it web redis-cli -a X ping',
  'ssh db.test <<EOF\nmysqladmin password X\nEOF',
  'RESULT=$(redis-cli -a X ping) && echo "$RESULT"',
  'if docker login -u me -p X; then echo in; fi',
  'cd app && sudo docker login -u me -p X',
  `psql -c "ALTER USER me PASSWORD 'X'"`,
  `mysql -e "CREATE USER me IDENTIFIED BY 'X'"`,
  `echo "SET PASSWORD FOR 'me'@'%' = PASSWORD('X')" | mysql`,
  "psql <<EOF\nCREATE USER me WITH PASSWORD 'X';\nEOF",
  // More command forms and passwords after `--` for runners.
  'npm run seed -- --admin-password X',
  'cargo run -- --password X',
  'npx vitest run -- --token X',
  'docker run --rm app -- --password X',
  'docker --context prod login -u me -p X registry.test',
  'docker -H tcp://h.test:2376 login -u me -p X registry.test',
  'docker --config /tmp/dc login -u me -p X',
  'az sql server create -n s -u admin -p X',
  "mysql -uroot -p'X' shop",
  'mysql -uroot -p"X" shop',
  'mysqldump -u root -p"X" shop',
  'mysqlimport -uroot -pX shop a.txt',
  'mariadb-admin -u root password X',
  'mariadbadmin -u root password X',
  "docker exec -it db mysql -u root -p'X' shop",
  `mysql -e "ALTER USER 'root'@'localhost' IDENTIFIED WITH mysql_native_password BY 'X'"`,
  `mysql -e "UPDATE mysql.user SET authentication_string=PASSWORD('X') WHERE User='root'"`,
  `sqlcmd -Q "CREATE LOGIN me WITH PASSWORD = N'X'"`,
  'redis-cli auth X',
  'redis-cli --pass X ping',
  'node tool.mjs --db-pass X',
  './deploy.sh --db-pass X',
  'keytool -importkeystore -srcstorepass X -deststorepass X',
  'echo X | sudo -p "" -S ls',
  'sshpass -d 3 -p X ssh h uptime',
  'openssl dgst -sha256 -hmac X a.txt',
  'curl -sSu me:X https://api.test/data',
  "curl -s -u me:'X' https://api.test/data",
  'curl -U me:X -x http://p.test https://api.test',
  'printf "anna:%s\\n" "X" | chpasswd',
  'bash -o pipefail -c "docker login -u me -p X reg.test"',
  'bash +e -c "docker login -u me -p X reg.test"',
  'bash --rcfile /tmp/rc -c "docker login -u me -p X reg.test"',
  'bash --init-file /tmp/rc -c "docker login -u me -p X reg.test"',
  'docker --context prod --config /tmp/dc -H tcp://h.test login -u me -p X reg.test',
  'docker -l debug --tlscacert /ca --tlscert /c --tlskey /k login -u me -p X',
  'mariadbdump -uroot -pX shop',
  'cargo -Z unstable-options login X',
  'echo X | sudo -n -S',
];

describe('a command of the agent that gives a program a password', () => {
  it.each(GIVES)('is stored without that password alone: %s', (command) => {
    expect(stored(command.replaceAll('X', X))).toBe(command.replaceAll('X', '[SECRET#1]'));
    // A short one is known nowhere else, so its place alone has to tell it.
    expect(stored(command.replaceAll('X', 'lamp7'))).toBe(command.replaceAll('X', '[SECRET#1]'));
  });

  it.each([
    [`docker login -u me -p 'it'\\''s a lamp'`, "docker login -u me -p '[SECRET#1]'"],
    ['docker login -u me -p lamp\\$river', 'docker login -u me -p [SECRET#1]'],
    [
      'sudo -S tee a.txt <<EOF\nlamp-river\n127.0.0.1 shop\nEOF',
      'sudo -S tee a.txt <<EOF\n[SECRET#1]\n127.0.0.1 shop\nEOF',
    ],
    [
      "docker login -u me --password-stdin <<< '$Jc6628w-plum'",
      "docker login -u me --password-stdin <<< '[SECRET#1]'",
    ],
    ["sudo -S ls <<< 'it'\\''s-Jc6628w'", "sudo -S ls <<< '[SECRET#1]'"],
    ['sudo -S ls <<< "me\\$Jc6628w"', 'sudo -S ls <<< "[SECRET#1]"'],
    [
      "docker login -u me -p '-Hx7702s-plum' registry.test",
      "docker login -u me -p '[SECRET#1]' registry.test",
    ],
    ["node a.mjs --password '-Hx7702s-plum'", "node a.mjs --password '[SECRET#1]'"],
    ["node a.mjs --password '@Hx7702s-plum'", "node a.mjs --password '[SECRET#1]'"],
    ["node a.mjs --password 'a/lamp/Hx7702s'", "node a.mjs --password '[SECRET#1]'"],
  ])('is stored without all of a password that was written with signs: %s', (command, left) => {
    expect(stored(command)).toBe(left);
  });

  it('is read again as it is', () => {
    for (const command of GIVES) {
      const once = stored(command.replaceAll('X', X));
      expect(stored(once)).toBe(once);
    }
  });

  it.each([
    'docker login registry.test',
    'docker login -u me --password-stdin < token.txt',
    'printf \'%s\' "$TOKEN" | docker login -u me --password-stdin',
    'echo "$PASSWORD" | sudo -S ls',
    'echo y | sudo -S apt-get install jq',
    'node tool.mjs --password "$PASSWORD" --token $(cat token.txt) --secret $SECRET',
    'docker login -u me -p "$(cat token.txt)" registry.test',
    'openssl pkcs12 -in a.p12 -passin file:pass.txt -passout env:PASS -out b',
    'openssl enc -d -aes256 -pass env:PASS_OF_SHOP -in a',
    'aws secretsmanager create-secret --name db --secret-string file://db.json',
    'vault kv put secret/db password=@password-of-shop',
    'http -a me:$PASSWORD shop.test',
    'htpasswd -b users me $PASSWORD',
    'kubectl create secret generic db --from-literal=a=$PASSWORD --from-literal b=$OTHER',
    'bw login me@shop.test $PASSWORD',
    'redis-cli AUTH me "$PASSWORD"',
    'ssh-keygen -t ed25519 -N "" -C me@shop.test -f key',
    // An option of the same letter.
    'docker run -u me -p 3000:3000 shop',
    'docker compose -p shop up -d login',
    'sudo -u me mkdir -p dist',
    'sudo ls -lS',
    'gh auth login -p ssh',
    'databricks auth login -p staging',
    'npx sentry-cli sourcemaps upload -p shop dist',
    'aws sso login --profile staging',
    'sshpass -e ssh -p 2222 db.test',
    'sshpass -f pass.txt scp -p a.txt db.test:',
    'mosquitto_pub -h db.test -p 1883 -t shop -m on',
    'security find-generic-password -a me -s shop -w login.keychain',
    'security import a.p12 -k build.keychain',
    'aws ssm put-parameter --name /shop/log-level --value debug --type String',
    'aws s3api put-object --bucket shop --key reports/of-the-last-year.csv',
    'psql --password shop -c "SELECT 1"',
    'mysql -u root --password shop',
    'openssl req -new -key a.pem -out b.csr',
    // A name like that of a secret, and another thing behind it.
    'docker build --secret id=npm,src=.npmrc -t shop .',
    'docker service create --secret db-of-the-shop nginx',
    'gcloud functions deploy shop --secret=db-of-the-shop',
    'gh cache delete --key node-of-the-last-year',
    'ansible-playbook --ask-become-pass deploy-of-the-shop',
    'python train.py --pad-token end-of-the-text --max-token 4096',
    'aws s3api list-objects --bucket shop --starting-token eyJhIjoxfQ8821k',
    'git config --global user.signingkey 3AA5C34371567BD2',
    'git config --global credential.helper store',
    'apptainer exec --pwd /opt/shop/app a.sif npm test',
    'node tool.mjs --auth oauth:github',
    'TOKEN=a1 npm test',
    'PASS=0; FAIL=0; npm test && PASS=$((PASS+1)); echo "$PASS passed"',
    'PASS=\'\\033[32mPASS\\033[0m\'; echo -e "$PASS"',
    'vault login -method userpass -path staff username=me',
    'docker build -t login -p x .',
    'docker compose run login -p 3000',
    'oc patch route login -p \'{"spec":{"replicas":2}}\'',
    'eas secret:create --name DB --type file --value ./a.json',
    'snowsql -p 443 -q "select 1"',
    'mongod -p 27017 --dbpath data',
    'ffmpeg -i in.mp4 -pass 1 -f null /dev/null',
    'ansible-playbook --private-key deploy.pem site.yml',
    'npm token create',
    'gh secret set DB_PASSWORD < file',
    'npx wrangler secret put API_TOKEN --env production',
    'kubectl create secret generic db --from-file=a',
    'kubectl get secret db -o jsonpath="{.data.a}"',
    // Words about it.
    'git commit -m "Add --password and docker login -p to the tool"',
    'git commit -m "Let a user be made with password \'later\'"',
    'git log --oneline --grep "mysqladmin password reset"',
    'grep -rn "docker login -p secret-of-shop" docs',
    'grep -rn -e --password src/cli/options.ts README.md',
    'rg -n -- --token README.md',
    'rg secret -b src',
    'echo "password: see the vault" >> README.md',
    'echo docker login -p name-of-the-shop',
    'cat > docs/login.md <<EOF\ndocker login -u me -p name-of-the-shop\nEOF',
    'npx vitest run -t "gives --password to the tool"',
    'echo "const a = 1" | npx eslint --stdin --stdin-filename a.js',
    'echo "no secrets" | grep secrets README.md',
    // Harmless commands that must not lose a word to anchored program or flag rules.
    'cat -- --token README.md',
    'cargo test --test login token_expires',
    'cargo nextest run login unlock',
    'cargo run -- login alice',
    'cargo run --example login demo',
    'cargo login --registry shop',
    'redis-cli GET login session_123',
    'redis-cli HSET login attempts 3',
    'redis-cli --eval script.lua login unlock',
    'valkey-cli GET login status',
    'keydb-cli GET unlock key',
    'wandb artifact get login my_artifact',
    'ngrok http 3000 --subdomain login myapp',
    'bw get item login myitem',
    'gh pr comment secret-rotation --body "Looks good"',
    'gh pr review secret-rotation --approve -b "Looks good"',
    'gh pr checkout secret-rotation -b review-rotation',
    'node secret-scan.mjs -b main',
    'npm run secret-scan -- -b main',
    'npm run secrets:set STAGE=prod',
    'npm run secrets:import REGION=eu',
    'npm pkg set scripts.password="vitest run src/password"',
    'python3 secret-santa.py --value 25',
    'bash secret-scan.sh -b main',
    'yarn secrets:diff -b main',
    'pnpm secrets:check -b main',
    'vault login -namespace shop -method oidc',
    'vault login -mfa totp -method userpass username=me',
    'htpasswd -nbm -h',
    'echo "a.txt" | sudo -n sort -S 1G',
    'echo shop | npx spack env add',
    'echo "numpy" | conda env add shop',
    'bash scripts/commit.sh "docker login -p works again"',
    'sh notify.sh "cargo login failed"',
    'echo "vault login failed" | bash scripts/note.sh',
    'pgcli -U me --password shop',
    'pgbench --password shop',
    'vacuumdb --password shop',
    'reindexdb --password shop',
    'clusterdb --password shop',
    'cmake -B build -DENABLE_PASSWORD=ON',
    'cmake -B build -DWITH_PASSWORD=ON -DWITH_TOKEN=ON',
    'docker run -e MYSQL_ALLOW_EMPTY_PASSWORD=yes -p 3306:3306 mysql:8',
    'docker run -e MYSQL_RANDOM_ROOT_PASSWORD=yes mysql:8',
    'helm install db bitnami/redis --set auth.usePassword=no',
    'terraform apply -var enable_password=1',
    'node a.mjs --enable-password yes',
    'node a.mjs --low-pass 80hz',
    'node a.mjs --high-pass 3.5k',
    'node a.mjs --first-pass a1',
    'python compile.py --pass inline-2',
    'opt --pass=inline2 a.ll',
    'node a.mjs --no-auth src:a2',
    'mysqladmin -u root -p shutdown',
    `psql -c "select * from user where password = 'x'"`,
    `psql -c "select * from login where password = 'x'"`,
  ])('stays as it is where it gives none: %s', (command) => {
    expect(stored(command)).toBe(command);
  });

  /** What stands beside it: checks, files and Git. */
  const BESIDE: Array<(command: string) => string> = [
    (command) => command,
    (command) => `${command} && npm test`,
    (command) => `npx tsc --noEmit; ${command}; npx vitest run 2>&1 | tail -4`,
    (command) => `${command} > out.txt 2>&1 && git commit -qm "Log in" && rm src/old.ts`,
    (command) => `cd app && ${command} | tee login.txt; echo x > src/a.ts`,
    (command) => `(${command}) || exit 1; npx eslint --fix src`,
    (command) => `docker login -u me -p X && ${command}`,
    (command) => `npx vitest run --token X && ${command}`,
  ];
  it.each(GIVES)('does the same for whoever reads what is stored: %s', (command) => {
    for (const beside of BESIDE) {
      // A here-document ends with its line.
      const whole = command.includes('<<EOF') ? `${beside('true')}\n${command}` : beside(command);
      const ran = whole.replaceAll('X', X);
      expect(sameFacts(factsOfCommand(ran), factsOfCommand(stored(ran))), ran).toBe(true);
      // A password with signs of the shell in it, and one like the name of a file.
      for (const value of ['lamp && npm test', 'src/b.ts']) {
        const other = whole.replaceAll(/(["'])X\1/g, `$1${value}$1`);
        expect(stored(other)).toBe(stored(other.replaceAll(value, 'lamp')));
      }
      const left = stored(ran);
      expect(left).toBe(whole.replaceAll('X', '[SECRET#1]'));
      const plain = JSON.stringify(factsOfCommand(whole.replaceAll('X', 'lamp')));
      expect(JSON.stringify(factsOfCommand(left)).replaceAll('[SECRET#1]', 'lamp')).toBe(plain);
    }
  });
});

describe('a command that gives no password', () => {
  const read = (path: string) =>
    readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8');
  /** Every text of a record, also of one that is written in a text as Codex does it. */
  const textsOf = (value: unknown): string[] => {
    if (typeof value === 'string')
      return /^[[{]"/.test(value) ? [value, ...textsOf(parsed(value))] : [value];
    return value && typeof value === 'object' ? Object.values(value).flatMap(textsOf) : [];
  };
  const parsed = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  const recordsOf = (adapter: string) => {
    const folder = `../../adapters/${adapter}/src/testing/fixtures`;
    return readdirSync(fileURLToPath(new URL(`../${folder}`, import.meta.url)))
      .flatMap((name) => read(`${folder}/${name}`).split('\n'))
      .flatMap((line) => textsOf(parsed(line)));
  };

  it.each<[string, () => string[]]>([
    ['records of Claude Code', () => recordsOf('claude-code')],
    ['records of Codex', () => recordsOf('codex')],
    [
      'made-up ones for the judge of checks',
      () => [
        ...everyForm(),
        ...misleading(),
        ...makeCommands(1, 1000, true),
        ...KNOWN_FAULTS.map(({ command }) => command),
      ],
    ],
    [
      'those with what they printed',
      () => [MADE, RUN].flatMap((all) => Object.values(all).flat()).map(({ command }) => command),
    ],
    [
      'those that remove files',
      () =>
        read('testing/shell/filesThatWent.txt')
          .split('\n')
          .map((line) => line.replace(/^(?:\S+ )?(?:\$|>) /, '')),
    ],
    [
      'those that write into files',
      () => [
        ...writtenCommands().map(({ command }) => command),
        ...Array.from({ length: 500 }, (_, n) => madeUpCommand(n).command),
      ],
    ],
  ])('loses no word: %s', (_, make) => {
    const commands = [...new Set(make())].filter((command) => command.trim());
    expect(commands.length).toBeGreaterThan(30);
    const lost = commands.filter((command) =>
      createRedactor(0, new KnownValues())
        .redactCommand(command)
        .findings.some(({ ruleId }) => ruleId === 'given-secret'),
    );
    expect(lost).toEqual([]);
  });
});
