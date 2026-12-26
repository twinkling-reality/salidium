import type { CanonicalEvent, ToolInput } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { KnownValues } from './knownValues.ts';
import { redactEvent } from './redactEvent.ts';
import { createRedactor } from './redactText.ts';

/*
 * `config` is the name of any file, and in `~/.aws` that of one with keys in it. No value here is
 * one that a rule knows alone, so it is only hidden where the file is known.
 */
const VALUE = 'mango-Wq8821k';
const HOME = '/Users/ada';

const base = {
  id: 'claude-code:a#1',
  sessionId: 'claude-code:a',
  provider: 'claude-code',
  ts: '2026-10-02T12:00:00.000Z',
  source: { provider: 'claude-code', channel: 'transcript' },
  callId: 'c1',
};

const event = (extra: object) => ({ ...base, ...extra }) as unknown as CanonicalEvent;

/**
 * What is stored of a call and its result. The program stands in `folder` when it calls, and in
 * `after` when it tells the result, which is judged by what was stored of the call.
 */
function stored(
  input: ToolInput,
  result: object,
  {
    folder = `${HOME}/shop`,
    after = folder as string | undefined,
    toolName = 'Bash',
    kind = 'tool.completed',
  } = {},
): string {
  const redactor = createRedactor(0, new KnownValues());
  const call = redactEvent(
    event({ kind: 'tool.called', toolName, title: 'A step', input, folder }),
    redactor,
  ).event;
  const kept = (call.kind === 'tool.called' && call.input) || input;
  const ended = event({ kind, toolName, isError: false, ...result, folder: after });
  const end = redactEvent(ended, redactor, {
    commandForCall: () => (kept.kind === 'command' ? kept.command : undefined),
    inputForCall: () => kept,
    originalForCall: () => (input.kind === 'command' ? input.command : undefined),
  });
  expect([call, end.event].some((one) => 'folder' in one)).toBe(false);
  return JSON.stringify([call, end.event]);
}

const printed = (outputExcerpt: string) => ({
  result: {
    kind: 'command',
    exit: { observation: 'explicit', code: 0 },
    outputExcerpt,
    outputChars: outputExcerpt.length,
    truncated: false,
  },
});

const ran = (command: string, cwd?: string, output = `route = ${VALUE}`, folder?: string) =>
  stored({ kind: 'command', command, ...(cwd ? { cwd } : {}) }, printed(output), { folder });

describe('a file that only its folder makes sensitive', () => {
  describe('is not shown by a command that runs in the folder', () => {
    it.each([
      [`${HOME}/.aws`, 'cat config'],
      ['~/.aws', 'cat config'],
      ['$HOME/.aws', 'cat config'],
      ['/home/ada/.aws', 'cat ./config'],
      ['/root/.aws', 'head -n 20 config'],
      ['C:\\Users\\ada\\.aws', 'cat config'],
      [`${HOME}/.aws/sso`, 'cat ../config'],
      [HOME, 'cat .aws/config'],
      [HOME, 'cd .aws && cat config'],
      [`${HOME}/.aws`, 'cat *'],
      [`${HOME}/.aws`, 'tail -n +1 *'],
      [`${HOME}/.aws`, 'for f in *; do cat "$f"; done'],
      [`${HOME}/.aws`, 'cat "$PWD/config"'],
      [`${HOME}/.aws`, 'cat $(pwd)/config'],
      [`${HOME}/.aws`, 'grep -r . .'],
      [`${HOME}/.aws`, 'grep -r route'],
      [`${HOME}/.aws`, 'rg route'],
      [`${HOME}/.aws`, 'rg -n route < /dev/null config'],
      [`${HOME}/.aws`, 'while read l; do echo "$l"; done < config'],
      [`${HOME}/.aws`, 'ls | xargs cat'],
      [`${HOME}/.aws`, 'find . -type f -exec cat {} +'],
      [`${HOME}/.aws`, 'bash -c "cat config"'],
      [`${HOME}/.aws`, 'x=$(cat config); echo "$x"'],
      [`${HOME}/.aws`, 'git diff'],
      [`${HOME}/.aws`, 'git show HEAD:config'],
      [`${HOME}/.aws`, 'git log -p -3'],
      [`${HOME}/.aws`, 'npm test; sudo cat config'],
      [`${HOME}/.aws`, 'echo "it is"\ncat config'],
      [`${HOME}/.ssh`, 'cat deploy_key_2'],
      [`${HOME}/.kube`, 'cat config'],
      [`${HOME}/.kube`, 'cat *'],
      [`${HOME}/.kube`, 'grep -rn . .'],
      [HOME, 'cd .kube && grep -r route'],
      [`${HOME}/.docker`, 'cat config.json'],
      [`${HOME}/.docker`, 'grep -r . .'],
      [`${HOME}/.config`, 'cat gcloud/route'],
      [`${HOME}/.config/gcloud`, 'cat route'],
      [`${HOME}/shop/.git`, 'cat config'],
      ['/proc/self', 'cat environ'],
      [`${HOME}/.aws`, 'rg route < /dev/null'],
      [`${HOME}/.aws`, 'ls | grep -r route'],
      [`${HOME}/.aws`, 'grep -R route'],
      [`${HOME}/.aws`, 'grep --recursive route'],
      [`${HOME}/.ssh`, 'cat 2026'],
      [`${HOME}/.ssh`, 'cat -n 1'],
      [`${HOME}/.aws`, 'cat $(ls | head -n 1)'],
      [`${HOME}/.aws`, 'cat $(grep -rl route .)'],
      [`${HOME}/.aws`, 'echo config | xargs cat'],
      [`${HOME}/.aws`, 'git ls-files | xargs cat'],
      [`${HOME}/.aws`, 'cat ~/names.txt | xargs cat'],
      [`${HOME}/.aws`, 'find -type f | sort | xargs grep route'],
      [`${HOME}/.aws`, 'xargs cat < ../names.txt'],
      [`${HOME}/.aws`, 'dd if=config'],
      [`${HOME}/.kube`, 'dd if=config bs=1k'],
      [`${HOME}/shop/.git`, 'dd if=config'],
      [`${HOME}/.aws`, 'cat x; echo "$(date)"; cat config; cd /tmp'],
    ])('in %s: %s', (cwd, command) => {
      expect(ran(command, cwd)).not.toContain(VALUE);
    });

    it.each([
      'cd ~/.aws && bash -c "cat config"',
      'cd ~/.aws && find . -type f -exec cat {} +',
      'cd ~/.aws && grep -r route',
      'cd ~/.kube && grep -r . .',
      'cd ~/.aws && git diff',
      'git -C ~/.aws diff',
      'git -C ~/.aws show HEAD:config',
      "cd 'C:\\Users\\ada\\.aws' && cat config",
      "cd ~ && cd 'C:\\Users\\ada\\.aws' && cat config",
      'grep -r . ~/.kube',
      'cd ~/.aws && echo "$(cat config)"',
      'cd ~/.aws; x=$(cat config); echo "$x"',
      '(cd ~/.aws && diff <(cat config) x)',
      'echo "$(cd ~/.aws && echo "$(cat config)")"',
      'echo `cd ~/.aws && cat config`',
      'cd ~/.aws && echo "`date` `cat config`"',
      'cd ~/.aw* && cat config',
      'cd ~/.{aws,ssh} && cat config',
      'cd ~/.[a]ws && cat config',
      'cd ~/.aws && cd ~/shop && cd - && cat config',
      'pushd ~/.aws && pushd ~/shop && popd && cat config',
      'env -C ~/.aws cat config',
      'env --chdir=/Users/ada/.aws A=1 cat config',
      'sudo -nD /root/.aws cat config',
      'sudo --chdir /root/.aws cat config',
      'docker exec -w /root/.aws web cat config',
      'docker exec -itw /root/.aws web cat config',
      "docker compose run --workdir=/root/.aws web sh -c 'cat config'",
      'env -C ~ env -C .aws cat config',
      'find ~/shop/.git -name config -exec cat {} +',
      'cd ~ && find .aws -name config -exec cat {} +',
      'cd ~/.aws && find . -type f | xargs cat',
      "ssh web 'cd ~/.aws && cat config'",
    ])('and by one that goes there itself: %s', (command) => {
      expect(ran(command)).not.toContain(VALUE);
    });

    it('where only the session says which folder it is', () => {
      expect(ran('cat config', undefined, `route = ${VALUE}`, `${HOME}/.aws`)).not.toContain(VALUE);
    });

    it.each([undefined, '', `${HOME}/shop`])(
      'also where the program is told to be in %s by then',
      (after) => {
        const folder = `${HOME}/.aws`;
        const input: ToolInput = { kind: 'command', command: 'cat config; cd ~/shop' };
        const output = printed(`route = ${VALUE}`);
        expect(stored(input, output, { folder, after })).not.toContain(VALUE);
      },
    );

    it('where the command names its folder from that of the session', () => {
      expect(ran('cat config', '.aws', `route = ${VALUE}`, HOME)).not.toContain(VALUE);
    });
  });

  describe('is not shown by a command that writes it there', () => {
    const line = `route = ${VALUE}`;
    it.each([
      `echo "${line}" > config`,
      `echo "${line}" >> "$PWD/config"`,
      `printf '%s\\n' "${line}" | tee -a config`,
      `cat > config <<'E'\n${line}\nE`,
      `cat > draft <<'E'\n${line}\nE\nmv draft config`,
      `sed -i '' 's/route = .*/${line}/' config`,
      `V=${VALUE}; echo "route = $V" > config`,
      `bash -c 'echo "${line}" > config'`,
      `python3 - <<'E'\nopen("config", "w").write("${line}")\nE`,
      `node -e 'fs.writeFileSync("config", "${line}")'`,
      `cat <<'E' > config\n${line}\nE\nls -la`,
      `apply_patch <<'E'\n*** Begin Patch\n*** Update File: config\n@@\n-route = none\n+${line}\n*** End Patch\nE`,
      `printf '%s' "$(echo "${line}")" > config`,
      `sh -c 'echo "${line}"' > config`,
      `f() { echo "${line}"; }; f > config`,
      `cat <(echo "${line}") > config`,
      `echo "it's here"\necho "${line}" > config`,
      `echo "${line}" > $F`,
      `env -C ~/shop echo "${line}" > config`,
      `echo "${line}" > /tmp/draft; env -C / cat /tmp/draft > config`,
    ])('%s', (command) => {
      expect(ran(command, `${HOME}/.aws`, `it is ${VALUE}`)).not.toContain(VALUE);
      expect(ran(`cd ~/.aws && ${command}`, undefined, `it is ${VALUE}`)).not.toContain(VALUE);
    });

    it.each([
      `D=~/.aws; cd "$D"; echo "${line}" > config`,
      `for d in ~/.aws; do cd "$d"; echo "${line}" > config; done`,
      `env -C ~/.aws sh -c 'echo "${line}" > config'`,
      `echo "${line}" | env -C ~/.aws tee config`,
      `sudo --chdir=/root/.aws sed -i 's/route = .*/${line}/' config`,
      `docker exec -w /root/.aws web sh -c 'echo "${line}" > config'`,
      `echo none > config; cd ~/.aws && echo "${line}" > config`,
    ])('nor by one that goes there itself: %s', (command) => {
      expect(ran(command, undefined, `it is ${VALUE}`)).not.toContain(VALUE);
    });

    it.each([
      [undefined, `env -C ~/.aws ls > config; echo "${line}" > config`],
      [`${HOME}/.aws`, `docker exec web sh -c 'echo "${line}" > config'`],
      [`${HOME}/.aws`, `ssh web 'echo "${line}" > config'`],
      [`${HOME}/.aws`, `echo "${line}" > "$REPO/config"`],
      [undefined, `env -C ~/.aws echo "${line}" > config`],
      [undefined, `cd ~/.aws && echo none > config; cd ~/shop && echo "${line}" > config`],
    ])('and another file keeps what it is given: in %s, %s', (cwd, command) => {
      expect(ran(command, cwd, 'done')).toContain(line);
    });

    it('and what a shell in brackets writes elsewhere stays', () => {
      const command = `(cd ~/.aws && ls); echo "${line}" > config`;
      expect(ran(command, undefined, 'done')).toContain(line);
    });

    const patch = `--- a/config\n+++ b/config\n@@ -1 +1 @@\n-route = none\n+${line}`;
    it.each([
      `git apply <<'E' && cd ~/shop\n${patch}\nE`,
      `cat > a.patch <<'E'\n${patch}\nE\ncd ~/.aws && git apply ../a.patch`,
    ])('as a patch, by the folder where it is applied: %s', (command) => {
      expect(ran(command, `${HOME}/.aws`, 'done')).not.toContain(VALUE);
    });

    it.each([
      `git apply <<'E'\n${patch}\nE\ncd ~/.aws && ls`,
      `cd ~/.aws && ls; cd ~/shop && git apply <<'E'\n${patch}\nE`,
    ])('and a patch of a project stays: %s', (command) => {
      expect(ran(command, undefined, 'done')).toContain(line);
    });
  });

  describe('is not shown by a tool of the agent that names it from there', () => {
    const folder = `${HOME}/.aws`;
    const changes = (path: string) => ({
      result: {
        kind: 'fileChanges',
        changes: [
          {
            path,
            changeType: 'modified',
            hunks: [
              {
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 1,
                lines: ['-route = none', `+route = ${VALUE}`],
              },
            ],
          },
        ],
      },
    });
    const generic = (excerpt: string) => ({ result: { kind: 'generic', excerpt } });

    it('in the lines that it changed, and the change says which file it is', () => {
      const text = stored({ kind: 'fileEdit', path: 'config' }, changes('config'), { folder });
      expect(text).not.toContain(VALUE);
      expect(text).toContain(`"path":"${folder}/config"`);
    });

    it('in a read', () => {
      const text = stored(
        { kind: 'fileRead', path: 'config' },
        { result: { kind: 'fileRead', path: 'config', suppressed: false } },
        { folder },
      );
      expect(text).toContain('"suppressed":true');
    });

    it('in the message of a failed edit', () => {
      const text = stored(
        { kind: 'fileEdit', path: 'config' },
        { errorExcerpt: `String not found: route = ${VALUE}` },
        { folder, toolName: 'Edit', kind: 'tool.failed' },
      );
      expect(text).not.toContain(VALUE);
    });

    it.each([
      [folder, undefined],
      [folder, '.'],
      [folder, 'config'],
      [HOME, '.aws'],
      [`${HOME}/shop`, folder],
    ])('in the lines of a search in %s, given %s', (folder, path) => {
      const input = { kind: 'search', query: 'route', ...(path ? { path } : {}) } as ToolInput;
      const found = generic(`config:3:route = ${VALUE}`);
      expect(stored(input, found, { folder, toolName: 'Grep' })).not.toContain(VALUE);
    });

    it.each([
      ['Grep', { kind: 'search', query: 'route' }],
      ['Grep', { kind: 'search', query: 'route', path: 'config' }],
      ['mcp__files__read', { kind: 'mcp', server: 'files', tool: 'read', pathArgs: ['config'] }],
    ] as Array<[string, ToolInput]>)(
      'also where the program is somewhere else by the time that it tells them: %s, %j',
      (toolName, input) => {
        const found = generic(`config:3:route = ${VALUE}`);
        const text = stored(input, found, { folder, after: `${HOME}/shop`, toolName });
        expect(text).not.toContain(VALUE);
      },
    );

    it('in the message of a search that failed', () => {
      const input: ToolInput = { kind: 'search', query: 'route' };
      const failed = { errorExcerpt: `config:3:route = ${VALUE}\nrg: x: No such file` };
      const text = stored(input, failed, { folder, toolName: 'Grep', kind: 'tool.failed' });
      expect(text).not.toContain(VALUE);
    });

    it('in what a tool of another server read or ran', () => {
      const read = {
        kind: 'mcp',
        server: 'files',
        tool: 'read_text_file',
        pathArgs: ['config'],
        argsExcerpt: '{"path":"config"}',
      } as ToolInput;
      const run = {
        kind: 'mcp',
        server: 'shell',
        tool: 'run',
        argsExcerpt: '{"command":"cat config"}',
      } as ToolInput;
      const elsewhere = {
        kind: 'mcp',
        server: 'shell',
        tool: 'run',
        argsExcerpt: `{"command":"cat config","cwd":"${folder}"}`,
      } as ToolInput;
      const found = generic(`route = ${VALUE}`);
      expect(stored(read, found, { folder, toolName: 'mcp__files__read' })).not.toContain(VALUE);
      expect(stored(run, found, { folder, toolName: 'mcp__shell__run' })).not.toContain(VALUE);
      expect(stored(elsewhere, found, { toolName: 'mcp__shell__run' })).not.toContain(VALUE);
    });
  });
});

describe('a folder alone withholds nothing', () => {
  const said = `ready, ${VALUE}`;
  it.each([
    'ls',
    'ls -la',
    'pwd && ls',
    'git status',
    'git log --oneline -5',
    'git diff --stat',
    'git show --stat HEAD',
    'aws s3 ls',
    'aws s3 ls | head -n 20',
    'aws s3 ls | grep mango',
    'aws s3 ls | sort -k 2 | cut -d : -f 1',
    'npm test',
    'npm test 2>&1 | tail -n 20',
    'find . -name "*.bak"',
    'rg --files',
    'wc -l config',
    'cat ~/notes.txt',
    'cat ../notes.txt',
    'cat /tmp/x',
    'cd ~/shop && cat config',
    'cd ../shop && cat config',
    'cd ~/shop\necho "it is"\ncat config',
    "ssh web 'cat config'",
    'which aws; echo done',
    "find ~/shop -name '*.ts' | xargs grep -n listen",
    'rg -l listen ~/shop | sort | head -n 5 | xargs cat',
    'ls ~/shop/*.md | xargs cat',
    'cat "$REPO/README.md"',
    'aws s3 ls | cut -d x -f 2',
    'aws s3api list-buckets | bat -l json',
    'aws s3 ls | sort -t x -k 2',
    'aws s3 ls | grep --color=never mango',
    'docker exec shop cat config',
    'kubectl exec pod/web -- cat config',
    'cat ~/shop/x < /dev/null',
    'git log --oneline main | wc -l',
    'n=$(ls | wc -l); echo "$n"',
    'cd ~/shop && cat "$(git rev-parse --show-toplevel)/config"',
  ])('of %s in ~/.aws', (command) => {
    expect(ran(command, `${HOME}/.aws`, said)).toContain(said);
  });

  it.each([
    [`${HOME}/.ssh`, 'grep -rn route $TMPDIR'],
    [`${HOME}/shop/config`, 'cat config'],
    [`${HOME}/shop/config`, 'grep -r . .'],
    [`${HOME}/shop/secrets`, 'cat routes.ts'],
    [`${HOME}/shop/secrets`, 'cat *'],
    [`${HOME}/shop/aws`, 'cat config'],
    [`${HOME}/shop/aws`, 'rg route'],
    [`${HOME}/shop/docker`, 'cat config.json'],
    [`${HOME}/shop/.docker`, 'cat Dockerfile'],
    [`${HOME}/shop/.docker`, 'grep -r . .'],
    [`${HOME}/shop/.claude`, 'cat CLAUDE.md'],
    [`${HOME}/shop/.claude`, 'grep -rn route .'],
    [`${HOME}/shop/.github`, 'cat config'],
    [`${HOME}/.config/nvim`, 'cat init.lua'],
    [`${HOME}/.kube`, 'cat notes.md'],
    [`${HOME}/shop`, 'git diff'],
    [`${HOME}/shop`, 'grep -rn route .'],
  ])('of a folder of a project: in %s, %s', (cwd, command) => {
    expect(ran(command, cwd, said)).toContain(said);
  });

  it('of a long script that goes from folder to folder', () => {
    const steps = (line: (n: number) => string) =>
      Array.from({ length: 1_500 }, (_, n) => line(n)).join('\n');
    const asks = steps((n) => `cd app${n} && v=$(git rev-parse HEAD) && npm test`);
    expect(ran(asks, undefined, said)).toContain(said);
    const patches = steps((n) => `cat > p${n} <<'E'\n+++ b/src/a${n}.ts\n+b\nE`);
    expect(ran(patches, `${HOME}/shop/.git`, said)).toContain('+++ b/src/a7.ts\\n+b');
  });

  it('of a command whose folder nobody recorded', () => {
    expect(ran('cat config', undefined, said, '')).toContain(said);
  });

  it('and one that can say nothing of a file is not stored', () => {
    expect(ran('cat config', undefined, said)).not.toContain('shop');
  });

  it.each([
    ['Glob', `config\ncredentials\n${VALUE}.bak`],
    ['Grep', `Found 2 files\nconfig\n${VALUE}.bak`],
  ])('of %s, which only says which files there are', (toolName, excerpt) => {
    const input = { kind: 'search', query: '*' } as ToolInput;
    const result = { result: { kind: 'generic', excerpt } };
    expect(stored(input, result, { folder: `${HOME}/.aws`, toolName })).toContain(VALUE);
  });

  it('and a change of an ordinary file keeps its name as it was given', () => {
    const input = { kind: 'fileEdit', path: 'src/config.ts' } as ToolInput;
    const text = stored(
      input,
      {
        result: {
          kind: 'fileChanges',
          changes: [{ path: 'src/config.ts', changeType: 'modified' }],
        },
      },
      { folder: `${HOME}/.claude/worktrees/shop` },
    );
    expect(text).toContain('"path":"src/config.ts"');
  });
});
