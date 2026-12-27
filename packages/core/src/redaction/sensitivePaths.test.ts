import { describe, expect, it } from 'vitest';
import {
  isCredentialDumpCommand,
  isRefusedRead,
  isSensitiveMcpFileRead,
  isSensitivePath,
  isSensitiveUri,
  namesSensitiveMcpFile,
  refusedReads,
  SUPPRESSED,
} from './sensitivePaths.ts';
import { withoutSensitiveWrites } from './sensitiveWrites.ts';

/** Every basename in the sensitive list, and a file under each sensitive directory or suffix. */
const SENSITIVE_NAMES = [
  '.env',
  '.envrc',
  '.flaskenv',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pypirc',
  '.netrc',
  '_netrc',
  '.pgpass',
  '.my.cnf',
  '.git-credentials',
  'auth.json',
  'credentials',
  'credentials.json',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'known_hosts',
  '.claude.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  '.env.local',
  'prod.env',
  'config/app-db.env',
  '.dev.vars',
  '.dev.vars.staging',
  'server.pem',
  'release.p12',
  'id_rsa.pub',
  '.ssh/config',
  '.aws/config',
  '.gnupg/pubring.kbx',
  '.config/gcloud/application_default_credentials.json',
  '.kube/config',
  '.git/config',
  '.docker/config.json',
  'service-account-prod.json',
  '.claude/settings.local.json',
  '.codex/config.toml',
  'app-secret.yaml',
];

const hex = (char: string) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;
const encodeAll = (name: string) =>
  [...name].map((char) => (char === '/' ? char : hex(char))).join('');

/** Spellings of `/repo/<name>` a tool might open as that file, none of them literally equal. */
function encodedVariants(name: string): Array<[string, string]> {
  const first = name[0] ?? '';
  const rest = name.slice(1);
  const lastSlash = name.lastIndexOf('/');
  const dir = name.slice(0, lastSlash + 1);
  const base = name.slice(lastSlash + 1);
  return [
    ['file URI', `file:///repo/${name}`],
    ['file URI with a host', `file://localhost/repo/${name}`],
    ['file URI with a query and a fragment', `file:///repo/${name}?v=1#top`],
    ['encoded first character', `file:///repo/${hex(first)}${rest}`],
    ['lower-case escape', `file:///repo/${hex(first).toLowerCase()}${rest}`],
    ['encoded second character', `file:///repo/${first}${hex(rest[0] ?? '')}${rest.slice(1)}`],
    ['every character encoded', `file:///repo/${encodeAll(name)}`],
    ['encoded separator', `file:///repo${hex('/')}${name}`],
    ['double encoding', `file:///repo/%25${hex(first).slice(1)}${rest}`],
    ['encoded plain path', `/repo/${hex(first)}${rest}`],
    ['upper case', `/REPO/${name.toUpperCase()}`],
    ['trailing dot', `/repo/${name}.`],
    ['trailing dot and space', `/repo/${name}. `],
    ['doubled separators', `/repo//${name.replaceAll('/', '//')}`],
    ['dot segment', `/repo/./${dir}./${base}`],
    ['parent segment', `/repo/src/../${name}`],
    ['backslashes', `C:\\repo\\${name.replaceAll('/', '\\')}`],
    ['encoded backslash', `file:///C:/repo${hex('\\')}${name}`],
    ['alternate data stream', `C:\\repo\\${name.replaceAll('/', '\\')}::$DATA`],
    ['NUL suffix', `file:///repo/${name}%00.txt`],
  ];
}

describe('sensitive path normalization', () => {
  for (const name of SENSITIVE_NAMES) {
    it.each(encodedVariants(name))(`recognizes ${name} given as a %s`, (_label, path) => {
      expect(isSensitivePath(path)).toBe(true);
    });
  }

  it.each([
    '/repo/src/env.ts',
    '/repo/README.md',
    '/repo/src/environment.ts',
    '/repo/docs/known_hosts.md',
    '/repo/src/auth.json.ts',
    '/repo/src/keys.tsx',
    '/repo/.envoy/listener.yaml',
    '/repo/.sshd/notes.md',
    'file:///repo/src/config.ts',
    'file://localhost/repo/src/%E2%9C%93.md',
    'file:///repo/docs/100%25.md',
    '/repo/My%20Documents/report.pdf',
    '/repo/./src//a.ts',
    '/repo/src/../lib/a.ts.',
    'C:\\repo\\src\\a.ts',
  ])('leaves an ordinary path alone: %s', (path) => {
    expect(isSensitivePath(path)).toBe(false);
  });

  it.each([
    ['a stray percent in a URI', 'file:///repo/notes/100%/readme.md'],
    ['a truncated escape', 'file:///repo/%2'],
    ['a non-hex escape', 'file:///repo/%ZZenv'],
    ['an incomplete UTF-8 sequence', 'file:///repo/%E0%A4%A.txt'],
    ['an overlong UTF-8 dot', 'file:///repo/%C0%AEenv'],
    ['encoding nested past the bound', `file:///repo/%25${'25'.repeat(9)}2Eenv`],
  ])('treats %s as sensitive rather than safe', (_label, path) => {
    expect(isSensitivePath(path)).toBe(true);
  });

  it.each([
    ['a tab in a URI', 'file:///repo/.e\tnv'],
    ['a newline in a URI', 'file:///Users/me/.a\nws/config'],
    ['a carriage return in a URI', 'file:///repo/.e\rnv'],
    ['a trailing control character in a URI', 'file:///repo/.env\u0001'],
    ['leading spaces before a URI', '  file:///repo/.env'],
    ['a trailing newline', '/repo/.env\n'],
    ['a trailing tab', '/repo/.npmrc\t'],
    ['a leading space', ' .env'],
    ['a Windows drive-relative path', 'C:.env'],
    ['a drive-relative key', 'c:id_rsa'],
    ['a drive-relative directory', 'D:.ssh\\config'],
    ['a directory stream', 'C:\\Users\\me\\.aws::$INDEX_ALLOCATION\\config'],
    ['a named directory stream', 'C:\\Users\\me\\.ssh:$I30:$INDEX_ALLOCATION\\id_rsa'],
    ['a path longer than any real one', `/repo/${'a/'.repeat(2100)}notes.md`],
  ])('recognizes %s', (_label, path) => {
    expect(isSensitivePath(path)).toBe(true);
  });

  it('bounds the work a hostile path list can cause', () => {
    const hostile = Array.from({ length: 32 }, (_, i) =>
      `/${i}${'secret'.repeat(150)}%252525252525252541`.slice(0, 1000),
    );
    const from = process.cpuUsage();
    isSensitiveMcpFileRead({ kind: 'mcp', server: 'fs', tool: 'read_file', pathArgs: hostile });
    // Generous: the unbounded version took over a second; this guards the order of magnitude.
    const { user, system } = process.cpuUsage(from);
    expect((user + system) / 1000).toBeLessThan(500);
  });

  it.each([
    '/repo/docs/100%.md',
    '/repo/docs/50%off.md',
    '/repo/notes/100%/.envrc-not',
    '/repo/%ZZ/readme.md',
    'C:\\repo\\100%\\a.ts',
  ])('reads a malformed escape in the native path %s as a literal percent', (path) => {
    expect(isSensitivePath(path)).toBe(false);
  });

  it('still decodes valid escapes in a native path, and checks the rest literally', () => {
    expect(isSensitivePath('/repo/%2Eenv')).toBe(true);
    expect(isSensitivePath('/repo/100%/%2Eenv')).toBe(true);
    expect(isSensitivePath('/repo/100%/.ENV.')).toBe(true);
  });

  it.each(['/repo/%ZZ/readme.md', '100%.md', 'file:///repo/%E0%A4%A'])(
    'treats a malformed escape in the URI value %s as sensitive',
    (value) => {
      expect(isSensitiveUri(value)).toBe(true);
    },
  );

  it('reads a web address as a path, since no tool opens it as a file', () => {
    expect(isSensitiveUri('https://x/?q=100%')).toBe(false);
    expect(isSensitiveUri('https://example.com/%E0%A4%A')).toBe(false);
    expect(isSensitiveUri('https://example.com/%2Eenv')).toBe(true);
  });

  it('reads a well-formed URI value as its path', () => {
    expect(isSensitiveUri('file:///repo/src/%63onfig.ts')).toBe(false);
    expect(isSensitiveUri('/repo/docs/100%25.md')).toBe(false);
    expect(isSensitiveUri('file:///repo/%2Eenv')).toBe(true);
  });

  it('decodes nested encoding within the bound', () => {
    expect(isSensitivePath('file:///repo/%25252Eenv')).toBe(true);
    expect(isSensitivePath('file:///repo/%25252Etxt')).toBe(false);
  });
});

describe('sensitive file output from a shell command', () => {
  it.each([
    'cat .ENV',
    'cat ./.env.',
    'head -n1 .//.ssh/id_rsa',
    'tail /home/me/.AWS/credentials',
    'cat src/../.env.production',
    'grep KEY ~/.KUBE/config',
    "cat $'.env'",
    "cat $'\\x2eenv'",
    "cat $'\\056env'",
    "cat $'\\u002eenv'",
    'cat $".env"',
  ])('suppresses %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });

  it('counts a command that could not be read, also among others of a code cell', () => {
    for (const command of [SUPPRESSED, `npm test && ${SUPPRESSED}`, `${SUPPRESSED} && ls`])
      expect(isCredentialDumpCommand(command)).toBe(true);
    expect(isCredentialDumpCommand(`echo '${SUPPRESSED}' > .env && npm test`)).toBe(false);
  });

  it.each([
    `awk '{printf "%s\\n", $1}' data.csv`,
    "grep -E '100%' notes.md",
    "sed 's/%d/N/' src/format.ts",
    'cat 100%.txt',
    "cat $'notes\\x2etxt'",
  ])('reads a literal percent in %s and does not suppress it', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(false);
  });
});

describe('MCP read arguments', () => {
  it.each(['relative_path', 'filePath', 'file_name', 'targetFile', 'source-file'])(
    'names a sensitive file under the key %s',
    (key) => {
      const read = (value: string, clipped = '') =>
        isSensitiveMcpFileRead({
          kind: 'mcp',
          server: 's',
          tool: 'read_file',
          argsExcerpt: `${JSON.stringify({ [key]: value })}${clipped}`,
        });
      expect(read('.env')).toBe(true);
      expect(read('.env', '…')).toBe(true);
      expect(read('notes.md')).toBe(false);
    },
  );

  const read = (argsExcerpt: string, pathArgs?: string[]) =>
    isSensitiveMcpFileRead({
      kind: 'mcp',
      server: 'filesystem',
      tool: 'read_file',
      argsExcerpt,
      ...(pathArgs ? { pathArgs } : {}),
    });

  it('normalizes path metadata and parsed arguments', () => {
    expect(read('{}', ['file:///repo/%2Eenv'])).toBe(true);
    expect(read(JSON.stringify({ uri: 'file:///repo/.%65nv' }))).toBe(true);
    expect(read(JSON.stringify({ request: { uris: ['file:///Repo//./ID_RSA.'] } }))).toBe(true);
    expect(read(JSON.stringify('file:///repo/%2Essh/id_ed25519'))).toBe(true);
    expect(read(JSON.stringify({ uri: 'file:///repo/src/config.ts' }))).toBe(false);
  });

  it('fails closed on a malformed escape under a URI key only', () => {
    expect(read(JSON.stringify({ uri: '/repo/%ZZ/readme.md' }))).toBe(true);
    expect(read(JSON.stringify({ url: 'file:///repo/%E0%A4%A' }))).toBe(true);
    expect(read(JSON.stringify({ request: { hrefs: ['/repo/a.ts', '/repo/100%.md'] } }))).toBe(
      true,
    );
    expect(read(JSON.stringify({ path: '/repo/%ZZ/readme.md' }))).toBe(false);
    expect(read(JSON.stringify({ paths: ['/repo/docs/100%.md'] }))).toBe(false);
    expect(read('{"uri":"/repo/%ZZ/readme.md","padding":"xx')).toBe(true);
    expect(read('{"path":"/repo/%ZZ/readme.md","padding":"xx')).toBe(false);
    expect(read('{}', ['/repo/%ZZ/readme.md'])).toBe(false);
    expect(
      isSensitiveMcpFileRead({
        kind: 'mcp',
        server: 'filesystem',
        tool: 'read_file',
        pathArgs: ['/repo/%ZZ/readme.md'],
        pathArgsUndecodable: true,
      }),
    ).toBe(true);
  });

  it('treats read_media_file as a read', () => {
    expect(
      isSensitiveMcpFileRead({
        kind: 'mcp',
        server: 'filesystem',
        tool: 'read_media_file',
        argsExcerpt: JSON.stringify({ path: '/repo/.env' }),
      }),
    ).toBe(true);
  });

  it.each(['file_uri', 'resource_uri', 'file_url', 'documentUri', 'FILE_URI', 'DOCUMENTURI'])(
    'treats %s as a URI argument, including when clipped',
    (key) => {
      expect(read(JSON.stringify({ [key]: 'file:///repo/%2Eenv' }))).toBe(true);
      expect(read(JSON.stringify({ [key]: 'file:///repo/%ZZ' }))).toBe(true);
      expect(read(`{"${key}":"file:///repo/%2Eenv","padding":"xx`)).toBe(true);
      expect(read(`{"${key}":"file:///repo/%ZZ","padding":"xx`)).toBe(true);
      expect(read(JSON.stringify({ [key]: 'file:///repo/notes.md' }))).toBe(false);
    },
  );

  it('does not treat unrelated words ending in url/uri as URI arguments', () => {
    expect(read(JSON.stringify({ curl: 'file:///repo/.env', furl: 'file:///repo/.env' }))).toBe(
      false,
    );
    expect(read('{"curl":"file:///repo/.env","padding":"xx')).toBe(false);
  });

  it('treats truncated or undecodable path metadata as sensitive on any MCP tool', () => {
    expect(
      namesSensitiveMcpFile({
        kind: 'mcp',
        server: 'fs',
        tool: 'custom_read',
        pathArgs: Array.from({ length: 32 }, (_, i) => `/repo/src/f${i}.ts`),
        pathArgsTruncated: true,
        argsExcerpt: '{"relative_path":"/repo/src/f0.ts"',
      }),
    ).toBe(true);
    expect(
      namesSensitiveMcpFile({
        kind: 'mcp',
        server: 'fs',
        tool: 'custom_read',
        pathArgs: ['/repo/%ZZ'],
        pathArgsUndecodable: true,
      }),
    ).toBe(true);
  });

  it('recovers an encoded path from a clipped excerpt, alone or in a list', () => {
    expect(read('{"uri":"file:///repo/%2Eenv","padding":"xx')).toBe(true);
    expect(read('{"paths":["/repo/a.ts","file:///repo/.%65nv"],"padding":"xx')).toBe(true);
    expect(read('{"path":"/repo/it\\"s/.ENV","padding":"xx')).toBe(true);
    expect(read('{"path":"/repo/\\u002eenv","padding":"xx')).toBe(true);
    expect(read('{"paths":["/repo/a.ts","/repo/b.ts"],"padding":"xx')).toBe(false);
  });
});

describe('shell commands that print a sensitive file', () => {
  it.each([
    // Prefixes that run the command after them.
    'sudo cat .env',
    'sudo -u root cat /root/.ssh/id_rsa',
    'sudo -E -n cat .env',
    'env cat .env',
    'env FOO=1 -u BAR cat .env',
    "env -S 'cat .env'",
    'command cat .env',
    'nice -n 10 cat .env',
    'time cat .env',
    'time -p cat .env',
    'timeout 5 cat .env',
    'nohup cat .env',
    'doas cat .env',
    'stdbuf -oL cat .env',
    'echo .env | xargs cat',
    'find . -name .env -print0 | xargs -0 cat',
    'printf "%s\\n" .env | xargs -I{} sudo cat {}',
    // Readers.
    ...['tac', 'nl', 'base64', 'xxd', 'od -c', 'hexdump -C', 'strings', 'head', 'tail', 'less']
      .concat(['more', 'bat', 'sort', 'uniq', 'cut -d= -f2', 'diff a.txt', 'jq .'])
      .map((reader) => `${reader} .env`),
    'dd if=.env',
    'cat prod.env',
    'yq e .a prod.env',
    'cat deploy/$STAGE.env',
    'cat ./db.env .dev.vars',
    'ssh host "cat /srv/PROD.ENV"',
    'git show HEAD:config/prod.env',
    "grep -E 'KEY|TOKEN' .env",
    'grep -e KEY .env*',
    'grep -r KEY ~/.aws',
    'rg --hidden KEY ~/.ssh',
    // Input redirection from a sensitive file.
    '< .env cat',
    'cat < .env',
    'cat 0<.env',
    'sort <.env',
    'while read -r line; do echo "$line"; done < .env',
    'echo "$(< .env)"',
    // Globs that match sensitive names.
    'cat .env*',
    'cat .env.*',
    'cat *.pem',
    'cat certs/*.key',
    'cat id_*',
    'cat ~/.ssh/id_*',
    'cat ~/.ssh/*',
    'cat .[e]nv',
    'cat .env{,.local}',
    'cat ~/.AWS/*',
    // Git objects named by path.
    'git show HEAD:.env',
    'git show :.env',
    'git show HEAD~1:./.ENV',
    'git cat-file -p HEAD:.env',
    'git cat-file blob main:config/.env.production',
    'git -C repo --no-pager show main:.npmrc',
    'git diff HEAD -- .env',
    'git log -p -- .env',
    // Scripts inside scripts.
    'echo $(cat .env)',
    'echo `cat .env`',
    'diff <(cat .env) .env.example',
    '(cat .env)',
    '{ cat .env; }',
    'if true; then cat .env; fi',
    "bash -c 'cat .env'",
    'sh -lc "sudo cat .env"',
    'eval "cat .env"',
    "find . -name '.env*' -exec cat {} ;",
    'find ~/.ssh -type f -exec cat {} +',
  ])('suppresses %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });

  it.each([
    'grep -rn TODO *',
    'grep -rn TODO .',
    'cat *.ts',
    'head -n 5 src/*.md',
    "grep -E '.*foo.*' src/a.ts",
    "rg -i '.*TODO.*' src",
    "sed 's/.*/x/' notes.txt",
    "awk '/.env/ {print}' .gitignore.bak",
    'cat .gitignore',
    'tail -f logs/server.log',
    'cat src/env.ts src/prod.env.ts',
    'cat environment.md dotenv',
    'cat .dev.varsity',
    'docker compose --env-file prod.env up',
    'node --env-file=prod.env server.js',
    'source prod.env && npm test',
    'grep -rn process.env src',
    'grep -rn import.meta.env src',
    'jq .services.web.env compose.json',
    'yq .services.web.env compose.yml',
    'yq e .services.web.env compose.yml',
    'yq eval-all .jobs.build.env ci.yml',
    'git log -S process.env -- src',
    'cat process.env',
    'cat < input.txt',
    'ls -la .env',
    'git add .env',
    'git show HEAD:src/a.ts',
    'git diff',
    'echo .env >> .gitignore',
    'cat <<EOF\nnot a file\nEOF',
    'sudo ls /root',
    "find . -name '*.tmp' | xargs rm",
    'timeout 5 node server.js',
    'xargs cat < files.txt',
  ])('leaves %s alone', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(false);
  });
});

describe('globs name a sensitive file only through a distinctive stem', () => {
  it.each([
    ['*secret*.json', true],
    ['auth*.json', true],
    ['.env*', true],
    ['.env.*', true],
    ['.[e]nv', true],
    ['*.pem', true],
    ['*.env', true],
    ['config/prod.env*', true],
    ['*env', true],
    ['.dev.v*', true],
    ['.dev.vars*', true],
    ['*.env.ts', false],
    ['env-*', false],
    ['prod.*', false],
    ['certs/*.key', true],
    ['id_*', true],
    ['~/.ssh/*', true],
    ['~/.aws/cred*', true],
    ['.npm*rc', true],
    ['*credential*', true],
    ['service-account-*.json', true],
    ['*.json', false],
    ['package*.json', false],
    ['tsconfig*.json', false],
    ['*.yaml', false],
    ['config/*.yml', false],
    ['*.ts', false],
    ['src/**/*.tsx', false],
    ['*', false],
    ['.en?', true],
    ['.*rc', true],
    ['.en*', true],
    ['.e*', true],
    ['.*', true],
    ['cred*', true],
    ['.git-cred*', true],
    ['*.ke?', true],
    ['.pg*', true],
    ['.my.c*', true],
    ['~/.s*/*', true],
    ['~/.kube/*', true],
    ['~/.codex/*', true],
    ['~/.docker/*', true],
    ['.github/*', false],
    ['.config/*.yml', false],
    ['*.js', false],
    ['*.tf', false],
    ['environment*.ts', false],
    ['docs/env-*.md', false],
  ])('cat %s: %s', (glob, sensitive) => {
    expect(isCredentialDumpCommand(`cat ${glob}`)).toBe(sensitive);
  });
});

describe('shell syntax the first review missed', () => {
  it.each([
    'cat .e\\\nnv',
    'ca\\\nt .env',
    'cat .e\\\r\nnv',
    'sudo -Eu root cat .env',
    'sudo -nEu root cat /root/.ssh/id_rsa',
    'env -iu X cat .env',
    'env - cat .env',
    'env -iu X',
    'set',
    'export',
    'export -p',
    'declare -x',
    'grep -f .env src/a.ts',
    'grep --file=.env src/a.ts',
    'git log -L1,9:.env',
    'git grep -f .env',
    'git show HEAD -- .env',
  ])('suppresses %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });

  it.each([
    'grep --exclude=.env -r KEY .',
    'grep --exclude .env -r KEY .',
    'grep --exclude-dir=.ssh -r KEY .',
    "rg -g '!.env' KEY",
    "rg --glob '!.env*' KEY src",
    "awk '/\\.env/' a.txt",
    "git grep '\\.env'",
    "git grep -e '.env' -- src",
    "git log -S '.env'",
    "git log --grep='.env'",
    "git log --author='.env bot'",
    "rg 'process\\.env\\.' src",
    "grep -rn 'process\\.env' src",
    "grep -e '\\.env' src/a.ts",
    "sed -e 's/.env/x/' notes.txt",
    "jq '.env' package.json",
    'set -e; npm test',
    'set -euo pipefail',
    'export FOO=1 && npm test',
    'echo a | xargs cat',
  ])('leaves %s alone', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(false);
  });

  it('reads an xargs pipeline once, however many readers it has', () => {
    const words = Array.from({ length: 1000 }, (_, i) => `src/file-${i}.ts`).join(' ');
    const command = `echo ${words} | ${'xargs cat; '.repeat(1000)}`;
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 5; run++) {
      const started = performance.now();
      expect(isCredentialDumpCommand(command)).toBe(false);
      best = Math.min(best, performance.now() - started);
    }
    // The per-segment rescan took over a second; once per command it is a few milliseconds.
    expect(best).toBeLessThan(250);
  });
});

describe('options that take no separate value do not hide the file after them', () => {
  it.each([
    'grep --color KEY .env',
    'grep --color=always KEY .env',
    'grep -C KEY .env',
    'grep --context KEY .env',
    'jq --tab . .env',
    'sed -l p .env',
    'sed --line-length 80 p .env',
    'git grep -n KEY .env',
    'git grep -m 1 KEY .env',
    'git grep -m1 KEY .env',
    'git log -p -m .env',
    'git log -p --pretty .env',
    'git log -p --format .env',
    'git log -p -n 5 .env',
    'git log -n5 -p .env',
    'git show -U .env',
    'git diff -S KEY .env',
    // A cluster's first value-taking letter takes the rest of it.
    'sudo -uroot cat .env',
    'sudo -Euroot cat .env',
    'sudo -h cat .env',
    'sudo --chdir /tmp cat .env',
    'sudo --user root --group wheel cat .env',
    'sudo -c staff cat .env',
    'sudo -R /jail cat .env',
    'env -P /usr/bin cat .env',
    'echo .env | xargs -J % cat %',
    'echo .env | xargs -R 2 -I % cat %',
    'echo .env | xargs -S 512 -I % cat %',
    'echo .env | xargs -e cat',
    'echo .env | xargs -l cat',
  ])('suppresses %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });

  it.each([
    'git log -n 5 -S .env',
    "git log --grep '.env' -n 3",
    'git grep -m 1 .env src',
    "git grep -e '.env' -m 2 src",
  ])('still reads a pattern value as a pattern in %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(false);
  });

  it('reads a long prefix chain in linear time', () => {
    const command = `${'nice '.repeat(20000)}cat .env`;
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 5; run++) {
      const started = performance.now();
      expect(isCredentialDumpCommand(command)).toBe(true);
      best = Math.min(best, performance.now() - started);
    }
    // Copying the remaining words at each prefix made this quadratic.
    expect(best).toBeLessThan(250);
  });
});

describe('the last option-parsing cases', () => {
  it.each([
    // format-patch: `-n` is --numbered, a flag.
    'git format-patch --stdout -1 -n .env',
    'git format-patch --stdout -1 -- .env',
    // Digits in a cluster.
    'xargs -0n 1 cat .env',
    'echo .env | xargs -0n 1 cat',
    'sudo -Eu0 cat .env',
    // A value attached to an unlisted option ends the cluster.
    'git log -p -O/dev/stdin .env',
    "gawk -d/tmp/x '{print}' .env",
    "gawk -d/tmp/v '{print}' .env",
    "awk -F/tmp/f '{print}' .env",
    'sed -i.bak -n "w /dev/stdout" .env',
    // Prefix options that need a value.
    'doas -a style cat .env',
    'env -L user cat .env',
    'env -L user',
    'xargs --max-procs 2 cat .env',
    'echo .env | xargs --max-args 1 cat',
    'echo .env | xargs --max-p 2 cat',
    'sudo --us root cat .env',
    'sudo --chd /tmp cat .env',
    'sudo --preserve-env cat .env',
    'nice -- cat .env',
    'sudo -u root -- cat .env',
    'timeout -k 5 -- 10 cat .env',
  ])('suppresses %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });

  it.each(['git format-patch --stdout -1 -n src/a.ts', "gawk -d/tmp/x '{print}' notes.txt"])(
    'leaves %s alone',
    (command) => {
      expect(isCredentialDumpCommand(command)).toBe(false);
    },
  );
});

describe('commands that print a bare credential', () => {
  it.each([
    'gcloud auth print-access-token',
    'gcloud --quiet auth application-default print-access-token',
    'gcloud secrets versions access latest --secret=db',
    'az account get-access-token --resource x',
    'aws configure get aws_secret_access_key --profile x',
    'aws secretsmanager get-secret-value --secret-id db --query SecretString --output text',
    'aws ssm get-parameter --name /db/password --with-decryption',
    'gh auth token',
    'op read op://vault/db/password',
    'vault kv get -field=password secret/db',
    'pass show db/prod',
    'gopass show db/prod',
    'bw --session x get password shop',
    'bw list items --search shop',
    'rbw get shop',
    'lpass show --password shop',
    'chamber read shop db_password',
    'keyring get shop me',
    'secret-tool lookup service shop',
    'gh auth status --hostname github.com -t',
    'gh auth status --show-token=true',
    'gh auth status -ht',
    'git credential fill',
    'bin/rails credentials:show --environment production',
    'ansible-vault view group_vars/all.yml',
    'sops -d config.yaml',
    'sops -d --output-type json secrets.enc.yaml',
    'sops -d --output-type=json secrets.enc.yaml',
    'sops -d --input-type yaml --output-type json secrets.enc.yaml',
    'sops --decrypt --extract \'["a"]\' config.yaml',
    'npx sops decrypt config.yaml | head -3',
    'security find-generic-password -s db -w',
    'heroku config:get DATABASE_URL',
    'kubectl get secret db -o yaml',
    'terraform output -raw db_password',
    // Options before the subcommand, with a value of their own or without.
    'kubectl -n prod get secret db -o yaml',
    'kubectl --context a --namespace prod get secrets -o json',
    'kubectl get -n prod -o json secret db',
    'kubectl get --ignore-not-found -l app=web secrets --output=yaml',
    'kubectl get secret db --template={{.data}}',
    'kubectl get cm,secret -o yaml',
    'kubectl get cm/web secret/db -o yaml',
    'kubectl get -Ao yaml secrets',
    'aws secretsmanager --region eu-west-1 get-secret-value --secret-id db',
    'kubectl create secret generic db --from-literal=p=x --dry-run=client -o yaml',
    'kubectl config view --raw',
    'kubectl config view --minify --raw -o yaml',
    'docker compose config',
    'docker compose -f a.yml -p shop config --format json',
    'docker-compose --env-file .env config',
    'docker inspect web',
    'docker container inspect web db',
    "docker inspect -f '{{.Config.Env}}' web",
    "docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' web",
    "docker inspect --format='{{json .Config}}' web",
    "podman inspect -f '{{json .}}' web",
    'npm run env',
    'yarn run env',
    'aws --profile dev --region eu-west-1 ssm get-parameter --name /db/password',
    'gcloud --project shop --quiet auth print-access-token',
    'op --account shop read op://vault/db/password',
    'echo $DB_PASSWORD',
    'echo "token: ${GITHUB_TOKEN}"',
    'cd x && printf "%s" "$API_KEY"',
  ])('withholds the output of %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });

  it.each([
    'gcloud auth list',
    'aws configure get region',
    'aws s3 ls',
    'gh auth status',
    'gh auth status --show-token=false',
    'gh auth status -hgithub.test',
    'gh pr view',
    'op whoami',
    'pass ls',
    'gopass ls',
    'bw get template item',
    'bw status',
    'lpass ls',
    'chamber exec shop -- npm test',
    'keyring set shop me',
    'git credential approve',
    'git log --grep "credential fill"',
    'bin/rails credentials:edit',
    'ansible-vault encrypt group_vars/all.yml',
    'sops -e config.yaml',
    'sops -d -i config.yaml',
    'sops -d --output plain.yaml secrets.enc.yaml',
    'sops -d --output=plain.yaml secrets.enc.yaml',
    'sops -d config.yaml | kubectl apply -f -',
    'sops -d config.yaml > plain.yaml && npm test',
    'security find-certificate -a',
    'kubectl get pods -o yaml',
    'kubectl get secrets',
    'kubectl -n prod get pods -o yaml',
    'kubectl -n secrets get pods -o yaml',
    'kubectl get pods secret -o yaml',
    'kubectl get pods -l secret -o yaml',
    'kubectl get secret db -lapp=foo',
    'kubectl create secret generic db --from-literal=p=x',
    'kubectl config view',
    'kubectl config get-contexts',
    'docker compose config --services',
    'docker compose config -q',
    'docker compose config --no-interpolate',
    "docker inspect -f '{{.State.Status}}' web",
    "docker inspect --format='{{json .NetworkSettings.Ports}}' web",
    'docker network inspect web',
    'docker image inspect web',
    'npm run env:check',
    'npm run test env',
    'aws --profile dev configure get region',
    'terraform output -raw url',
    'echo $HOME',
    'echo $GITHUB_TOKEN | docker login --password-stdin',
    'echo "TOKEN=$GITHUB_TOKEN" > settings.txt',
    'gh auth token | docker login --password-stdin',
  ])('keeps the output of %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(false);
  });
});

describe('a credential behind a pipe', () => {
  it.each([
    "kubectl get secret db -o jsonpath='{.data.password}' | base64 -d",
    'kubectl get secret db -o json | jq -r .data.password | base64 --decode && echo',
    'gcloud auth print-access-token | cut -c1-200',
    'gh auth token 2>/dev/null | head -1',
    'echo $DB_PASSWORD | tr a b',
    'gh auth token | tee token.txt',
    'gh auth token |& cat',
    'gh auth token | sudo cat',
    "ssh web 'vault kv get -field=password secret/db | rev'",
  ])('is withheld when the next command only passes it on: %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });

  it.each([
    'gh auth token | docker login --password-stdin',
    "gh auth token | tr -d '\\n' | docker login --password-stdin",
    'gh auth token | base64 > token.b64',
    'gh auth token | tee token.txt > /dev/null',
    'gh auth token | wc -c',
    'echo "$OPENAI_API_KEY" | grep -q sk- && echo set',
    'gh auth token | grep -Ec gho_',
    'gh auth token | pbcopy; cat README.md',
    'echo $GITHUB_TOKEN | sha256sum | cut -c1-8',
    'kubectl get secret db -o yaml | kubectl apply -f -',
    'gh auth token | while read token; do curl example.com; done',
    'gh auth token |',
  ])('keeps the output when it ends elsewhere: %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(false);
  });
});

describe('a tee into a sensitive file', () => {
  it.each([
    'echo "ROUTE=x" | tee -a .env',
    'echo "ROUTE=x" | sudo tee /etc/app/.env',
    'mkdir -p app && echo "ROUTE=x" | tee app/.env.local',
    'npm test; echo "ROUTE=x" | tee secrets.yml',
    'cat <<EOF | tee -a .env\nROUTE=x\nEOF',
    "sudo tee /etc/app/.env <<'EOF'\nROUTE=x\nB=2\nEOF\n",
  ])('prints what it writes: %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });

  it.each([
    'echo "ROUTE=x" | tee -a .env > /dev/null',
    'echo "ROUTE=x" | tee -a .env | wc -l',
    'echo "ROUTE=x" | tee -a .env && npm test',
    'npm run build && echo "ROUTE=x" | tee .env.local',
    'npm test | tee .env.test.log',
    'cat <<EOF | tee .env\nROUTE=x\nEOF\nnpm test',
    "cat > setup.sh <<'EOF'\necho x | tee .env\nEOF",
    'npm test 2>&1 | tee test.log',
  ])('says nothing of the output of %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(false);
  });
});

describe('a comment in a command', () => {
  it.each([
    ["# don't change anything yet\ncat .env"],
    ['ls # the 6" one\ncat .env'],
    ["(# it's here\ncat .env)"],
    ["echo a#'b' && cat .env"],
    ['echo $# && cat .env'],
  ])('does not hide what follows it: %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });

  it('is not read as a command', () => {
    expect(isCredentialDumpCommand('ls # cat .env comes later')).toBe(false);
  });
});

describe('a quote in a text hides nothing after it', () => {
  it.each([
    "cat > notes.md <<'EOF'\nIt's a note\nEOF\ncat .env",
    "cat > notes.md <<'EOF'\nsay \"hello\nEOF\ncat .env",
    "git commit -F - <<'EOF'\nDon't show it\nEOF\nprintenv",
    'git commit -m "$(cat <<\'EOF\'\nsay "hello (it is late)\nEOF\n)" && cat .env',
    "python3 - <<'EOF'\nprint('a')  # don't\nEOF\nhead -3 .env",
    "# don't worry\ncat .env",
    "grep -c '`' README.md; cat .env; echo '`'",
    "grep -n '```' README.md; cat .env; grep -n '```' NOTES.md",
  ])('%j', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });

  it.each([
    "cat > notes.md <<'EOF'\nIt's a note\nEOF\nnpx vitest run",
    'git commit -m "Fix the user\'s page\n\nIt doesn\'t set the environment"',
    "grep -nE 'cat|env' README.md; echo '`'",
    "python3 - <<'EOF'\nenv = {'a': 1}\nEOF",
    'node -e "\nconst env = process.env.CI;\nexport default env;\n"',
  ])('keeps the output of %j', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(false);
  });
});

describe('a command that only names a secret command in quotes', () => {
  it.each([
    'rg "env" packages',
    "rg 'env'",
    'grep -rn "env | sort" docs',
    'curl -s localhost:3000/config | grep "env"',
    'npx vitest run -t "env"',
    "npx vitest run -t 'cat .env'",
    'npx vitest run 2>&1 | grep "env"',
    'pytest -k "env"',
    'npx vitest run && echo "env"',
    'git log --oneline --grep="printenv"',
    'git commit -m "cat .env: hide what it prints"',
    'python3 -c "print(\'env\')"',
    'npm test # not "env"',
    'docker exec web grep -rn "env" src',
    "echo $'it\\'s' && rg 'env'",
    'echo "say \\"it" && rg "env"',
    "cat > a.test.ts <<'EOF'\nit('env | sort', () => {});\nEOF\nnpx vitest run a.test.ts",
  ])('keeps the output of %j', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(false);
  });

  it.each([
    'git commit -m "Say why\n\nIt is late" && cat .env',
    "git commit -F - <<'EOF'\nsay \"hello\nEOF\necho 'ok' && cat .env",
  ])('still finds the command that follows in %j', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });
});

describe('a command after a change of folder', () => {
  it.each([
    'cd ~/.aws && cat config',
    'cd ~ && cd .kube; head config',
    '(cd ~/.ssh && cat *)',
    'cd ~/.aws && rg key',
    'cd .aws/sso && ls; cd ..; cat config',
    'cd .aws && ls; cd ../.aws; cat config',
    'pushd ~/.docker && jq . < config.json',
    '(cd /tmp && ls); (cd ~/.aws && (cd sso && ls); cat config)',
    'cd ~/.aws && pushd /tmp && ls && popd && cat config',
    'cd ~/.aws && cd /tmp && ls && cd - && cat config',
    'cd /tmp; ls; cd; cd .aws; cat config',
    `cd ~/.aws && head -1 ${Array.from({ length: 600 }, (_, i) => `f${i}.ts`).join(' ')} config`,
  ])('prints a sensitive file by its bare name: %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });

  it.each([
    'cd app && cat config',
    'cd ~/.aws && ls',
    'cd .aws && ls; cd ..; cat config',
    'cd infra/.aws && ./render.sh && cd ../.. && cat config',
    'cd ~/.aws && cat ~/notes.txt /tmp/x',
    'cd ~/.kube && cat cache.json',
    'cd app && rg key',
    '(cd ~/.aws && ls); cat config',
    'cat <(cd ~/.aws && ls) config',
    'pushd ~/.ssh >/dev/null; ls; popd >/dev/null; cat config',
    'cd ~/.aws && ls; cd - >/dev/null; cat config',
    'cd ~/.aws; ls; cd; cat config',
    `cd src && head -1 ${Array.from({ length: 600 }, (_, i) => `f${i}.ts`).join(' ')}`,
  ])('does not in %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(false);
  });
});

describe('the number of a descriptor before a redirection', () => {
  it.each(['env 2>/dev/null', 'env 2>&1 | sort', 'export 2>&1', 'set 2>/dev/null', 'cat 0< .env'])(
    'is no argument in %s',
    (command) => {
      expect(isCredentialDumpCommand(command)).toBe(true);
    },
  );

  it.each(['env 2>/dev/null npm test', 'export 2>/dev/null A=1', 'echo $GITHUB_TOKEN 1>token.txt'])(
    'drops no more of the rest in %s',
    (command) => {
      expect(isCredentialDumpCommand(command)).toBe(false);
    },
  );
});

describe('a command that another program runs', () => {
  it.each([
    'ssh web cat .env',
    "ssh -i ~/keys/web -p 2222 -o BatchMode=yes me@web 'cd /app && cat .env'",
    'ssh -tt web -v printenv',
    'ssh -J jump web -- env',
    'ssh -- web cat .env',
    'ssh jump ssh web cat .env',
    'ssh web "sudo docker compose exec web env"',
    "ssh web 'cat .env' | head -3",
    'sshpass -p x ssh web cat .env',
    'tailscale ssh me@web cat .env',
    'docker exec web env',
    'docker exec -it -u root -w /app web cat .env',
    'docker exec -itu root --env-file app.list web printenv',
    'docker --context prod -H tcp://a container exec web cat .env',
    "docker exec web sh -c 'cat /app/.env'",
    'docker run --rm -it -v /srv:/srv --name x --network=host node:24 cat /srv/.env',
    'docker run --rm --env-file .env node:24 env',
    'docker run --entrypoint cat --rm img /app/.env',
    "docker run --entrypoint=sh img -c 'cat /app/.env'",
    'docker run --rm --entrypoint env img',
    'docker compose exec web env',
    'docker compose -f a.yml -p shop exec -T --index 2 web cat .env',
    'docker compose run --rm --no-deps -e A=1 web printenv',
    "docker compose run --entrypoint 'cat .env' web",
    'docker-compose exec -T web cat .env',
    'podman exec web cat .env',
    'nerdctl -n k8s.io exec web env',
    'kubectl exec web -- env',
    'kubectl -n shop exec -it deploy/web -c app -- cat /app/.env',
    "kubectl exec --stdin --tty web --container app -- sh -c 'env | sort'",
    'kubectl exec -f web.yaml -- env',
    'kubectl run tmp --rm -it --image=busybox --command -- env',
    'oc exec web -- printenv',
    'k3s kubectl exec web -- env',
    "gcloud compute ssh web --zone a --command='cat .env'",
    "aws ecs execute-command --cluster a --task b --interactive --command 'cat .env'",
    'aws ecs execute-command --task b --interactive --command env',
    "fly ssh console -a shop -C 'cat .env'",
    "vagrant ssh web -c 'cat .env'",
    'heroku run -a shop -- env',
    'multipass exec vm -- cat .env',
    'limactl shell vm cat .env',
    'lxc exec box -- cat .env',
    'op run --env-file=.env -- printenv',
    'doppler run -p a -c dev -- env',
    "doppler run --command 'env | sort'",
    'dotenvx run -f .env -- env',
    'dotenv -e .env -- printenv',
    'dotenv -f .env run -- env',
    'aws-vault exec prod -- env',
    'chamber exec shop db -- env',
    'direnv exec . env',
    'npx -y dotenv -- env',
    "npx -c 'env'",
    'pnpm --filter web exec env',
    'npm exec -- env',
    'uv run --env-file .env printenv',
    'poetry run env',
    'pipenv run env',
    'bundle exec env',
    "su - deploy -c 'cat .env'",
    "su -lc 'cat .env' deploy",
    'chroot /srv cat .env',
    'script -q /dev/null cat .env',
    'caffeinate -i -t 5 cat .env',
    'arch -arm64 cat .env',
    'noglob cat .env',
    "flock /tmp/lock -c 'cat .env'",
    "watch -n 1 'cat .env'",
    'echo .env | xargs docker exec web cat',
    'wsl -d Ubuntu -- env',
    'wsl cat .env',
    'mosh me@web -- cat .env',
    'nsenter -t 1 --mount --net env',
    'systemd-run --user --pipe -p A=b env',
    'machinectl shell root@box /usr/bin/env',
    'npx env-cmd -f .env printenv',
    'k exec web -- env',
    'k get secret db -o yaml',
    'cat /proc/1/environ',
    "docker exec web sh -c 'tr \\\\0 \\\\n < /proc/1/environ'",
    'strings /proc/*/environ',
  ])('withholds the output of %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });

  it.each([
    'ssh web uptime',
    'ssh -i ~/.ssh/id_rsa web',
    'ssh -T git@example.com',
    "ssh web 'cd /app && git log -3 && ls -la .env'",
    'ssh env uptime',
    'docker ps',
    'docker exec web ls -la .env',
    'docker exec -it env npm test',
    'docker exec -e env web npm test',
    'docker run --rm --env-file .env -v ./.env:/app/.env node:24 npm test',
    'docker run --name env --rm img',
    'docker run --rm img',
    'docker build --secret id=env,src=.env .',
    'docker compose --env-file .env up -d',
    'docker compose exec env npm test',
    'docker compose run --rm web npm test',
    'docker compose logs env',
    'kubectl exec web -- ls',
    'kubectl exec -c env web -- npm test',
    'kubectl get pods -n env',
    'kubectl set env deploy/web A=1',
    'heroku run -a env rails c',
    'op run --env-file=.env -- npm start',
    'dotenv -e .env -- npm start',
    'dotenv set A 1',
    'npx vitest run',
    'pnpm --filter env test',
    'pnpm run env:check',
    'poetry export',
    'uv run pytest',
    'su deploy',
    'constructor(private env: Env) {}',
  ])('keeps the output of %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(false);
  });

  it.each([
    ['ssh '],
    ['ssh "'],
    ['docker exec '],
    ['docker exec a '],
    ['docker run --entrypoint docker a run '],
    ['kubectl exec '],
    ['kubectl exec a -- '],
    ['op run '],
    ['npx '],
    ['su -c '],
    ['ssh a $('],
    ['ssh a ` '],
  ])('reads %j said thousands of times without trying each again', (part) => {
    const command = `${part.repeat(32_000)}ls`;
    let best = Infinity;
    for (let round = 0; round < 3; round++) {
      const from = process.cpuUsage();
      isCredentialDumpCommand(command);
      const { user, system } = process.cpuUsage(from);
      best = Math.min(best, (user + system) / 1000);
    }
    expect(best).toBeLessThan(500);
  });
});

describe('names that end in .env', () => {
  it.each([
    ['prod.env', true],
    ['/srv/app/config/DB.env', true],
    ['Copy of prod.env', true],
    ['context.env', true],
    ['prod.env/', true],
    ['.dev.vars.production', true],
    // Code that a tool is given as a word.
    ['process.env', false],
    ['globalThis.process.env', false],
    ['import.meta.env', false],
    ['Bun.env', false],
    ['this.env', false],
    // Other files.
    ['prod.env.ts', false],
    ['vite-env.d.ts', false],
    ['env', false],
    ['src/env', false],
    ['my-dotenv', false],
    ['a.dev.vars', false],
  ])('%s: %s', (path, sensitive) => {
    expect(isSensitivePath(path)).toBe(sensitive);
  });

  it.each([
    'git commit -m "Read the port from process.env"',
    'git commit -m "Move the settings to prod.env"',
    'echo "process.env" >> notes.md',
    'rg process.env src | tee uses.txt',
    'sed -i "s/process.env/import.meta.env/" src/a.ts',
    `python3 - <<'END'\ns = open("a.ts").read()\nopen("a.ts", "w").write(s.replace("process.env", "import.meta.env"))\nEND`,
    `node -e "fs.writeFileSync('a.ts', 'export const env = process.env')"`,
    `cat > vite.config.ts <<'END'\nexport default { define: { 'process.env': '{}' } };\nEND`,
  ])('%s stays as it is', (command) => {
    expect(withoutSensitiveWrites(command)).toBe(command);
  });

  it.each([
    'echo "ROUTE=mango" > prod.env',
    'echo "ROUTE=mango" | tee -a config/db.env',
    'cat > .dev.vars <<END\nROUTE=mango\nEND',
    'for stage in dev prod; do echo "ROUTE=mango" > "$stage.env"; done',
    `python3 -c "open('prod.env', 'w').write('ROUTE=mango')"`,
    `node -e "fs.writeFileSync(\`\${stage}.env\`, 'ROUTE=mango')"`,
    `python3 -c "for s in stages: open(f'{s}.env', 'w').write('ROUTE=mango')"`,
  ])('what %s writes is withheld', (command) => {
    expect(withoutSensitiveWrites(command)).not.toContain('mango');
  });
});

describe('what another agent is refused to read', () => {
  /** What a rule closes, read out of its own text: its names, one after the other, at any depth. */
  const closes = (rule: string, path: string) => {
    const names = rule.slice('Read(**/'.length, -1).split('/');
    const parts = path.split('/');
    return parts.some((_, at) =>
      names.every((name, i) => {
        const pieces = name.split('*').map((piece) => piece.replace(/\W/g, '\\$&'));
        return new RegExp(`^${pieces.join('.*')}$`).test(parts[at + i] ?? '/');
      }),
    );
  };

  it.each(SENSITIVE_NAMES)('closes %s, also further down and as a folder', (name) => {
    const path = name.replace(/^\//, '');
    expect(refusedReads().filter((rule) => closes(rule, path))).not.toEqual([]);
    for (const spelled of [path, `a/b/${path}`, `${path}/index.ts`, path.toUpperCase()])
      expect(isRefusedRead(spelled)).toBe(true);
  });

  it('closes nothing that no rule names', () => {
    for (const path of [
      'src/a.ts',
      'environment.ts',
      'src/keys.ts',
      'ssh/config',
      '.claude/x.md',
    ]) {
      expect(refusedReads().filter((rule) => closes(rule, path))).toEqual([]);
      expect(isRefusedRead(path)).toBe(false);
    }
  });

  it('writes each rule as one argument that Claude Code understands', () => {
    const rules = refusedReads();
    expect(rules.slice(0, 2)).toEqual(['Read(**/.env)', 'Read(**/.envrc)']);
    expect(rules).toContain('Read(**/.config/gcloud/*)');
    for (const rule of rules) expect(rule).toMatch(/^Read\(\*\*\/[^\s(),/]+(?:\/[^\s(),/]+)*\)$/);
    expect(new Set(rules).size).toBe(rules.length);
  });

  it('knows a folder by its name, and a letter that the disk takes for another one', () => {
    expect(isRefusedRead('src/credentials/index.ts')).toBe(true);
    expect(isRefusedRead('home/.ssh/deploy')).toBe(true);
    expect(isRefusedRead('id_r\u017fa')).toBe(true);
    expect(isRefusedRead(`${'a/'.repeat(3_000)}b.ts`)).toBe(true);
  });
});

describe('.git/config, where the address of a remote can hold a token', () => {
  it.each([
    'cat .git/config',
    'grep url .git/config',
    'cd .git && cat config',
    'cat .git/c*',
    'git -C app status; cat app/.git/config',
  ])('%s prints it', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });

  it.each([
    'cat .gitignore',
    'cat .gitattributes .gitmodules',
    'ls -la .git*',
    'ls -l .git/config',
    'git config --get user.name',
    'git config --list',
    'git remote -v',
    'git diff -- .gitignore',
    'grep -rn x .',
    'grep -rn x .git',
    'cat .git/HEAD .git/packed-refs',
    'cat .github/workflows/ci.yml',
    'cat .github/*',
    'cat src/config',
    'find . -path ./.git -prune -o -name config -print',
    'rg -n x --hidden -g "!.git/*" .',
  ])('%s does not', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(false);
  });

  it('keeps what git itself is told', () => {
    const command =
      'git config user.name "Ada" && git remote set-url origin https://a.example/b.git';
    expect(withoutSensitiveWrites(command)).toBe(command);
    expect(withoutSensitiveWrites('echo "url = mango" >> .git/config')).not.toContain('mango');
  });
});

describe('a command that reads a sensitive file and prints nothing of it', () => {
  it.each([
    "sed -i 's/^PORT=.*/PORT=4100/' .env && curl -sI localhost:4100",
    "sed -i '' -e 's/a/b/' .env; npm test",
    "sed -Ei.bak 's/a/b/' .env",
    "sed --in-place 's/a/b/' .env",
    'grep -q KEY .env && echo set',
    'grep -qE "^KEY=" .env',
    'grep -c . .env',
    'grep --quiet KEY .env && echo set',
    'grep --silent KEY .env && echo set',
    'grep --count KEY .env',
    'grep -L KEY .env .env.local',
    'grep --files-with-matches KEY .env',
    'grep --files-without-match KEY .env',
    'rg --count-matches KEY .env',
    'grep -rl KEY ~/.aws',
    'rg -c KEY .env',
    'rg --files ~/.ssh',
    'git ls-files | grep env; git log --oneline -- .env',
    'git log -5 --format=%h -- .env',
    'git log --stat -- .env',
    'git diff --name-only -- .env',
    'git diff --stat HEAD~1 .env',
    'git show --name-status HEAD -- .env',
    "sed -i .bak 's/^PORT=.*/PORT=4100/;/^OLD=/d' .env && npm test",
    "sed -i '/^A=/,$ s|a/b|c\\|d|gi; $a B=1' .env",
    'grep -l KEY .env .env.local | sort | head -n 5',
    'git diff --stat .env | tail -n 1',
    'n=$(grep -rl KEY .env* | wc -l); echo "$n"',
    'test -f .env && grep -q KEY .env || echo "KEY is missing in .env" >&2',
    'cp .env.example .env && sed -i s/a/b/ .env && npm test',
    'grep -q KEY .env || echo "KEY=1" >> .env; git add .env.example && git status',
    "bash -c 'grep -q KEY .env && echo set'",
    'grep -q KEY .env && git diff -- src && git show HEAD:src/a.ts',
    'grep -q KEY .env && grep -rn port src && rg port',
    "cat > a.js <<'E'\nclass A {\n  set(name, n) {\n    this.n = n;\n  }\n}\nE\nnpm test",
    'python3 -c "\nseen = 1\nset(seen)\n"',
  ])('is no reason to withhold the output: %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(false);
  });

  it.each([
    "sed -i 's/a/b/' .env && cat .env",
    "sed -i 's/a/b/w /dev/stdout' .env",
    'sed -i -f change.sed .env',
    "sed -n 's/a/b/p' .env",
    'grep -q KEY .env; grep KEY .env',
    'grep -A c KEY .env',
    'grep -e -c .env',
    'rg -L KEY .env',
    'git log -p --oneline -- .env',
    'git log -U5 -- .env',
    'git diff --stat -p .env',
    'git diff --stat --patch .env',
    'git diff --cached .env',
    'git show --stat HEAD:.env',
    'git show --oneline HEAD -- .env',
    'git log --cc -- .env',
    "cat > a.js <<'E'\nset(name, n) {\nE\nset",
    "echo 'a' && (set)",
    "sed -i 's/^A=.*/&/w out.txt' .env && cat out.txt",
    "sed -i -e 's/a/b/' -e 'w out.txt' .env",
    "sed -i '1e cat .env' .env",
    "sed -i --debug 's/a/b/' .env",
    'sed -i --file=change.sed .env',
    'rg -l --json KEY .env',
    'rg -c --json KEY .env',
    'grep -R KEY ~/.aws',
    'grep --recursive KEY ~/.aws',
  ])('and one that prints a line of it is: %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });

  describe('and one that hands its name on to what opens it', () => {
    it.each([
      'cat $(grep -l KEY .env .env.local)',
      'head -5 `rg -l KEY .env*`',
      'for f in $(grep -l KEY .env*); do cat "$f"; done',
      'grep -l KEY .env* | while read f; do cat "$f"; done',
      'f=$(grep -L KEY .env .env.local); cat "$f"',
      'grep -l KEY .env* | head -1 | xargs -I{} sh -c "cat {}"',
      'grep -lZ KEY .env* | parallel -0 cat',
      'grep -l KEY .env > list; cat $(cat list)',
      '(grep -l KEY .env) | xargs cat',
      '{ date; grep -l KEY .env; } | xargs perl -ne print',
      'for d in a b; do rg -l KEY $d/.env; done | xargs sh show.sh',
      'bash -c "grep -l KEY .env" | xargs perl -ne print',
      'list() { grep -l KEY .env; }; list | xargs perl -ne print',
      'rg --files .env.local | xargs perl -ne print',
      'cat $(git diff --name-only -- .env)',
      'git diff --name-status .env | cut -f 2 | while read f; do node show.js "$f"; done',
      'cat $(git log --format= --name-only -1 -- .env)',
      'less $(git show --stat HEAD -- .env)',
    ])('is none that prints nothing: %s', (command) => {
      expect(isCredentialDumpCommand(command)).toBe(true);
    });
  });

  describe('and where another part can print of the same file', () => {
    it.each([
      'grep -q KEY .env && source .env && echo "$ROUTE"',
      'grep -c . .env; set -a; . ./.env; node -e "console.log(process.env.ROUTE)"',
      'grep -q KEY .env && python3 -c "print(open(\'.env\').read())"',
      "node -p \"require('fs').readFileSync('.env', 'utf8')\"; grep -c KEY .env",
      "sed -i 's/a/b/' .env && node show.js .env",
      "sed -i 's/a/b/' .env && cp .env shown.txt && head shown.txt",
      "sed -i 's/a/b/' .env && git diff",
      "sed -i 's/a/b/' .env && git diff HEAD~1",
      "sed -i 's/a/b/' .env && git show",
      "sed -i 's/a/b/' .env && git add -p",
      "sed -i 's/a/b/' .env && git diff --",
      'git log --oneline -- .env && git show',
      'grep -q KEY .env && grep -rn KEY .',
      'grep -q KEY .env && rg --hidden KEY',
      'F=.env && grep -q KEY .env && cat $F',
      'for f in .env .env.local; do grep -q KEY .env && cat $f; done',
      "bash -c 'grep -q KEY .env' && git diff",
      "grep -q KEY .env && bash -c 'git diff'",
      'grep -q KEY .env && bash -c \'cat "$1"\' _ .env',
      "echo it's\ngrep -q KEY .env\ngit diff",
      'echo .env | xargs grep -q KEY && git diff',
      'if [ -n "$(grep -c KEY .env)" ]; then git diff; fi',
    ])('it is none either: %s', (command) => {
      expect(isCredentialDumpCommand(command)).toBe(true);
    });
  });
});

describe('the example of a .env in what git shows', () => {
  it.each([
    'git diff .env.example',
    'git diff HEAD~1 -- apps/web/.env.sample',
    'git diff main...feature -- .env.template src',
    'git show HEAD -- .env.example',
    'git log -p -- .env.example',
  ])('stands there with its name as without it: %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(false);
  });

  it.each([
    'git diff .env.example .env',
    'git diff .env.example.local',
    'git diff .env.production',
    'git diff ~/.aws/.env.example',
    'git show HEAD:.env.example',
    // The example can have been the `.env` itself before.
    'git log --follow -p -- .env.example',
    'cat .env.example',
  ])('and no other file does: %s', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });
});
