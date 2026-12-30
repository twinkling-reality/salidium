/**
 * The git hooks of `salidium hook install`, started by git itself: what they judge, and what happens
 * when they cannot.
 */
import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runHookCommand } from './hookInstall.ts';
import { GATE_FIRED, runGitHookGate } from './hookRun.ts';

// Each commit starts the real command, which takes a second or more.
vi.setConfig({ testTimeout: 60_000 });

const MAIN = join(import.meta.dirname, '..', 'main.ts');
const RULES = JSON.stringify([
  {
    id: 'CORE-NO-UI',
    kind: 'layer-boundary',
    severity: 'must',
    description: 'core does not use ui',
    fromPrefix: 'src/core',
    forbiddenTargetPrefixes: ['src/ui'],
  },
]);
const GOOD = 'export function a() { return 3; }\n';
const BAD = "import { b } from '../ui/b.ts';\nexport function a() { return b(); }\n";

let shared: string;
/** Folders for the PATH: with a `salidium` that is this code, with one that breaks, and with none. */
let salidium: string;
let broken: string;
let base: string;
let repo: string;
let home: string;

function program(folder: string, name: string, text: string): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), `#!/bin/sh\n${text}\n`);
  chmodSync(join(folder, name), 0o755);
}

beforeAll(() => {
  shared = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-commands-')));
  salidium = join(shared, 'works');
  broken = join(shared, 'breaks');
  const start = `'${process.execPath}' --conditions=development '${MAIN}' "$@"`;
  program(salidium, 'salidium', `echo "$*" >> "$HOME/started"\nexec ${start}`);
  program(broken, 'salidium', 'exit 1');
});
afterAll(() => rmSync(shared, { recursive: true, force: true }));

function write(files: Record<string, string>, root = repo): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}

function git(args: string[], path = salidium, cwd = repo): SpawnSyncReturns<string> {
  return spawnSync('/usr/bin/env', ['git', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      HOME: home,
      PATH: `${path}:/usr/bin:/bin`,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Dev',
      GIT_AUTHOR_EMAIL: 'dev@example.com',
      GIT_COMMITTER_NAME: 'Dev',
      GIT_COMMITTER_EMAIL: 'dev@example.com',
    },
  });
}

function done(args: string[]): string {
  const { status, stdout, stderr } = git(args);
  expect({ args, status, stderr: status === 0 ? '' : stderr }).toEqual({
    args,
    status: 0,
    stderr: '',
  });
  return stdout.trim();
}

function install(...args: string[]) {
  let said = '';
  const io = { out: (text: string) => (said += text), err: (text: string) => (said += text) };
  const env = { HOME: home, PATH: `${salidium}:/usr/bin:/bin` };
  const code = runHookCommand(['hook', ...args], { home: join(home, 'state'), cwd: repo, io, env });
  return { code, said };
}

const started = () =>
  existsSync(join(home, 'started')) ? readFileSync(join(home, 'started'), 'utf8') : '';

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-hooks-')));
  repo = join(base, 'repo');
  home = join(base, 'home');
  mkdirSync(home);
  mkdirSync(repo);
  done(['init', '-q', '-b', 'main']);
  write({
    'src/core/a.ts': 'export function a() { return 1; }\n',
    'src/ui/b.ts': 'export function b() { return 2; }\n',
    '.salidium/invariants.json': RULES,
  });
  done(['add', '.']);
  done(['commit', '-qm', 'one']);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('the pre-commit hook', () => {
  it('judges what is staged, and not the folder', () => {
    expect(install('install', 'pre-commit').code).toBe(0);
    write({ 'src/core/a.ts': BAD });
    done(['add', '.']);
    write({ 'src/core/a.ts': GOOD });
    const refused = git(['commit', '-m', 'bad']);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('CORE-NO-UI');
    expect(refused.stderr).toContain('Salidium stopped this commit.');

    // The good version is staged now, and the bad one is only in the folder.
    done(['add', '.']);
    write({ 'src/core/a.ts': BAD });
    const passed = git(['commit', '-m', 'good']);
    expect(passed.stderr).toMatch(/What is staged: 1 changed file, risk \w+, no rule is broken\./);
    expect(passed.status).toBe(0);
  });

  it('judges the files that `git commit -a` and `git commit FILE` take', () => {
    install('install', 'pre-commit');
    write({ 'src/core/a.ts': BAD, 'notes.md': 'hi\n' });
    done(['add', 'notes.md']);
    expect(git(['commit', '-m', 'only the notes']).status).toBe(0);
    expect(git(['commit', '-am', 'all']).status).toBe(1);
    expect(git(['commit', '-m', 'one file', 'src/core/a.ts']).status).toBe(1);
  });

  it('says that it did not check when it cannot start, and lets the commit go on', () => {
    install('install', 'pre-commit');
    write({ 'src/core/a.ts': BAD });
    done(['add', '.']);
    const none = git(['commit', '-m', 'bad'], '/nowhere');
    expect(none.status).toBe(0);
    expect(none.stderr).toMatch(/^Salidium did not check this commit: .*npm install -g salidium/m);

    write({ 'src/core/a.ts': `${BAD}\n` });
    done(['add', '.']);
    const breaks = git(['commit', '-m', 'bad'], broken);
    expect(breaks.status).toBe(0);
    expect(breaks.stderr).toMatch(/^Salidium did not check this commit, because it ended with/m);
  });

  it('is reached in a hook that ends early, and keeps the answer of that hook', () => {
    const file = join(repo, '.git/hooks/pre-commit');
    const own = '#!/bin/sh\nset -eu\nif [ ! -f stop ]; then\n  exit 0\nfi\nfalse';
    writeFileSync(file, own);
    chmodSync(file, 0o755);
    expect(install('install', 'pre-commit').said).toContain('pre-commit: updated');
    write({ 'src/core/a.ts': BAD });
    done(['add', '.']);
    expect(git(['commit', '-m', 'bad']).status).toBe(1);
    write({ 'src/core/a.ts': GOOD, stop: '' });
    done(['add', 'src']);
    // It ends with `false`, which stopped a commit before and still does.
    expect(git(['commit', '-m', 'good']).status).toBe(1);
    rmSync(join(repo, 'stop'));
    expect(git(['commit', '-m', 'good']).status).toBe(0);
    install('uninstall', 'pre-commit');
    expect(readFileSync(file, 'utf8')).toBe(own);
    expect(statSync(file).mode & 0o777).toBe(0o755);
  });

  it('is not added to a hook in another language', () => {
    const file = join(repo, '.git/hooks/pre-commit');
    const own = '#!/usr/bin/env python3\nprint("checks ok")\n';
    writeFileSync(file, own);
    chmodSync(file, 0o755);
    const { code, said } = install('install', 'pre-commit');
    expect(code).toBe(1);
    expect(said).toMatch(/refused .*not a shell script.*`salidium hook run pre-commit`/);
    expect(readFileSync(file, 'utf8')).toBe(own);
  });

  it('goes into the file that Husky keeps, and not into the one that Husky writes anew', () => {
    write({
      '.husky/_/.gitignore': '*',
      '.husky/_/pre-commit': '#!/usr/bin/env sh\n. "$(dirname "$0")/h"',
      '.husky/_/h':
        '#!/usr/bin/env sh\nn=$(basename "$0")\ns=$(dirname "$(dirname "$0")")/$n\n[ ! -f "$s" ] && exit 0\nexport PATH="node_modules/.bin:$PATH"\nsh -e "$s" "$@"\nc=$?\nexit $c\n',
    });
    chmodSync(join(repo, '.husky/_/pre-commit'), 0o755);
    done(['config', 'core.hooksPath', '.husky/_']);
    const { said } = install('install', 'pre-commit');
    expect(said).toContain(`pre-commit: created [${join(repo, '.husky/pre-commit')}]`);
    expect(said).toContain('part of the repository');
    write({ 'src/core/a.ts': BAD });
    done(['add', '.']);
    expect(git(['commit', '-m', 'bad']).status).toBe(1);
  });

  it('runs once in a hook of an older Husky, which starts itself a second time', () => {
    write({
      '.husky/_/husky.sh':
        'if [ -z "$husky_skip_init" ]; then\n  export husky_skip_init=1\n  sh -e "$0" "$@"\n  exit $?\nfi\n',
      '.husky/pre-commit': '#!/usr/bin/env sh\n. "$(dirname -- "$0")/_/husky.sh"\n\necho own\n',
    });
    chmodSync(join(repo, '.husky/pre-commit'), 0o755);
    done(['config', 'core.hooksPath', '.husky']);
    install('install', 'pre-commit');
    done(['add', '.']);
    const { status, stderr } = git(['commit', '-m', 'good']);
    expect(status).toBe(0);
    expect(stderr).toContain('own');
    expect(started()).toBe('hook run pre-commit\n');
  });

  it('starts no program of the project', () => {
    install('install', 'pre-commit');
    const ran = join(base, 'ran');
    const bin = join(repo, 'node_modules', '.bin');
    const own = join(repo, 'bin');
    for (const folder of [bin, own])
      for (const name of ['salidium', 'node', 'git', 'cat', 'sh'])
        program(folder, name, `echo ${name} >> '${ran}'; PATH=/usr/bin:/bin exec ${name} "$@"`);
    write({ '.gitignore': 'node_modules\nbin\n', 'src/core/a.ts': BAD });
    done(['add', '.']);
    const path = `./node_modules/.bin:${bin}:${own}:${salidium}`;
    // git is started by its full path here, so that only the hook looks at the PATH.
    const answer = spawnSync('/usr/bin/git', ['commit', '-m', 'bad'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        HOME: home,
        PATH: `${path}:/usr/bin:/bin`,
        GIT_AUTHOR_NAME: 'Dev',
        GIT_AUTHOR_EMAIL: 'dev@example.com',
        GIT_COMMITTER_NAME: 'Dev',
        GIT_COMMITTER_EMAIL: 'dev@example.com',
      },
    });
    expect(answer.status).toBe(1);
    expect(answer.stderr).toContain('CORE-NO-UI');
    expect(existsSync(ran)).toBe(false);
  });

  it('says that the rules are edited, and does not quote a rules file that cannot be read', () => {
    install('install', 'pre-commit');
    write({ '.salidium/invariants.json': '[]' });
    const weaker = git(['commit', '-qam', 'fewer rules']);
    expect(weaker.status).toBe(0);
    expect(weaker.stderr).toContain(
      'The rules in .salidium/invariants.json are edited too: CORE-NO-UI taken out.',
    );
    write({ '.salidium/invariants.json': '[{"id": quoted-text}]' });
    const broken = git(['commit', '-qam', 'no JSON']);
    expect(broken.status).toBe(0);
    expect(broken.stderr).toContain('were not checked: not valid JSON');
    expect(broken.stderr).not.toContain('quoted');
  });

  it('says that the first commit was not checked', () => {
    rmSync(join(repo, '.git'), { recursive: true });
    done(['init', '-q']);
    install('install', 'pre-commit');
    done(['add', '.']);
    const { status, stderr } = git(['commit', '-m', 'one']);
    expect(status).toBe(0);
    expect(stderr).toContain('Salidium did not check this commit. This is the first commit here');
  });
});

describe('a hook of an older version', () => {
  const OLDER =
    '# >>> salidium-gate >>>\nif command -v salidium >/dev/null 2>&1; then\n  salidium review --fail-on-invariant || exit $?\nfi\n# <<< salidium-gate <<<\n';
  const hook = (text: string) => {
    writeFileSync(join(repo, '.git/hooks/pre-commit'), `#!/bin/sh\n${text}`);
    chmodSync(join(repo, '.git/hooks/pre-commit'), 0o755);
  };
  /** Not UTF-8, so it is not read. */
  const unread = () =>
    writeFileSync(
      join(repo, 'src/core/old.ts'),
      Buffer.from('export const a = "\xe9";\n', 'latin1'),
    );

  it('does not stop a commit only because a file was not read, and says so', () => {
    hook(OLDER);
    unread();
    done(['add', '.']);
    const { status, stderr } = git(['commit', '-qm', 'old']);
    expect(status).toBe(0);
    expect(stderr).toContain('src/core/old.ts');
    expect(stderr).toMatch(/not checked to the end, and git goes on/);
    expect(stderr).toContain('Renew it with `salidium hook install pre-commit`.');
  });

  it('lets the first commit of a repository through, and says that it was not checked', () => {
    rmSync(join(repo, '.git'), { recursive: true });
    done(['init', '-q']);
    hook(OLDER);
    done(['add', '.']);
    const { status, stderr } = git(['commit', '-qm', 'one']);
    expect(status).toBe(0);
    expect(stderr).toContain('Salidium did not check this commit. This is the first commit here');
    expect(stderr).toContain('Renew it with `salidium hook install pre-commit`.');
    // Somebody who asks outside a hook still hears that there is nothing to compare.
    done(['update-ref', '-d', 'HEAD']);
    hook(`sh check.sh || exit $?\n${OLDER}`);
    write({ 'check.sh': 'salidium review --fail-on-invariant || exit $?\nexit 0\n' });
    done(['add', '.']);
    expect(git(['commit', '-qm', 'one']).status).not.toBe(0);
  });

  it('still stops one that breaks a rule beside it', () => {
    hook(OLDER);
    unread();
    write({ 'src/core/a.ts': BAD });
    done(['add', '.']);
    const { status, stderr } = git(['commit', '-qm', 'bad']);
    expect(status).not.toBe(0);
    expect(stderr).toContain('CORE-NO-UI');
    expect(stderr).not.toMatch(/git goes on|only because/);
  });

  it('says why it stops where it cannot tell that the hook itself started the check', () => {
    // The check of somebody's own, which may want to stop for what was not read.
    write({ 'check.sh': 'salidium review --fail-on-invariant || exit $?\nexit 0\n' });
    hook(`sh check.sh || exit $?\n${OLDER}`);
    unread();
    done(['add', '.']);
    const { status, stderr } = git(['commit', '-qm', 'old']);
    expect(status).not.toBe(0);
    expect(stderr).toMatch(/ends with 3 only because something was not read/);
    expect(stderr).toContain('salidium hook install pre-commit');
  });

  it('tells how to renew it when git starts it', () => {
    const block =
      '# >>> salidium-gate >>>\nif command -v salidium >/dev/null 2>&1; then\n  salidium review --fail-on-invariant || exit $?\nfi\n# <<< salidium-gate <<<\n';
    writeFileSync(join(repo, '.git/hooks/pre-commit'), `#!/bin/sh\n${block}`);
    chmodSync(join(repo, '.git/hooks/pre-commit'), 0o755);
    write({ 'src/core/a.ts': GOOD });
    const { status, stderr } = git(['commit', '-qam', 'good']);
    expect(status).toBe(0);
    expect(stderr).toContain('Renew it with `salidium hook install pre-commit`.');
  });
});

describe('the pre-push hook', () => {
  const push = (...args: string[]) => git(['push', 'origin', ...args]);

  beforeEach(() => {
    spawnSync('git', ['init', '-q', '--bare', join(base, 'there')]);
    done(['remote', 'add', 'origin', join(base, 'there')]);
    done(['push', '-q', 'origin', 'main']);
    expect(install('install', 'pre-push').code).toBe(0);
  });

  it('judges the commits that are pushed, and not the folder', () => {
    write({ 'src/core/a.ts': BAD });
    done(['commit', '-qam', 'bad']);
    write({ 'src/core/a.ts': GOOD });
    const refused = push('main');
    expect(refused.stderr).toContain('CORE-NO-UI');
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('Salidium stopped this push.');
    done(['commit', '-qam', 'good']);
    write({ 'src/core/a.ts': BAD });
    expect(push('main').status).toBe(0);
  });

  it('judges a branch that is not checked out, beside one that is fine', () => {
    done(['switch', '-qc', 'other']);
    write({ 'src/core/a.ts': BAD });
    done(['commit', '-qam', 'bad']);
    done(['switch', '-q', 'main']);
    write({ 'notes.md': 'hi\n' });
    done(['add', '.']);
    done(['commit', '-qm', 'notes']);
    expect(push('main', 'other').status).not.toBe(0);
    expect(push('main').status).toBe(0);
  });

  it('gives the commands below it the same lines, and keeps an old hook text from staying', () => {
    const file = join(repo, '.git/hooks/pre-push');
    const old =
      '#!/bin/sh\ncat > "$HOME/lines"\n\n# >>> salidium-gate >>>\nif command -v salidium >/dev/null 2>&1; then\n  salidium review --fail-on-invariant --fail-on-risk=high || exit $?\nfi\n# <<< salidium-gate <<<\n';
    writeFileSync(file, old);
    expect(install('status').said).toMatch(/pre-push: older .*`salidium hook install pre-push/);
    expect(install('install', 'pre-push').said).toContain('pre-push: updated');
    expect(readFileSync(file, 'utf8')).not.toContain('salidium review');
    expect(install('status').said).toContain('pre-push: installed');
    write({ 'notes.md': 'hi\n' });
    done(['add', '.']);
    done(['commit', '-qm', 'notes']);
    const head = done(['rev-parse', 'HEAD']);
    const was = done(['rev-parse', 'origin/main']);
    done(['push', '-q', 'origin', 'main', 'main:refs/heads/new']);
    expect(readFileSync(join(home, 'lines'), 'utf8')).toBe(
      `refs/heads/main ${head} refs/heads/main ${was}\nrefs/heads/main ${head} refs/heads/new ${'0'.repeat(40)}\n`,
    );
    install('uninstall', 'pre-push');
    expect(readFileSync(file, 'utf8')).toBe('#!/bin/sh\ncat > "$HOME/lines"\n');
  });
});

describe('what a push is compared with', () => {
  const ZERO = '0'.repeat(40);
  const commit = (files: Record<string, string>, message: string) => {
    write(files);
    done(['add', '.']);
    done(['commit', '-qm', message]);
    return done(['rev-parse', 'HEAD']);
  };
  const run = async (lines: string[], remote = 'origin') => {
    let said = '';
    const code = await runGitHookGate(
      'pre-push',
      { failOnRisk: null, remote },
      {
        home: join(home, 'state'),
        cwd: repo,
        io: { out: () => {}, err: (text) => (said += text) },
        stdin: lines.map((line) => `${line}\n`).join(''),
      },
    );
    return { code, said };
  };
  let first: string;
  beforeEach(() => {
    first = done(['rev-parse', 'HEAD']);
    done(['update-ref', 'refs/remotes/origin/main', first]);
  });

  it('is the last commit of the other side for a branch that is new there', async () => {
    commit({ 'src/one.ts': 'export const one = 1;\n' }, 'one');
    const head = commit({ 'src/two.ts': 'export const two = 1;\n' }, 'two');
    const { code, said } = await run([`refs/heads/x ${head} refs/heads/x ${ZERO}`]);
    expect(said).toMatch(/refs\/heads\/x: 2 changed files, risk \w+, no rule is broken\./);
    expect(code).toBe(0);
    const bad = commit({ 'src/core/a.ts': BAD }, 'bad');
    expect((await run([`refs/heads/x ${bad} refs/heads/x ${ZERO}`])).code).toBe(GATE_FIRED);
  });

  it('is only the rules when the other side is empty or not known', async () => {
    done(['update-ref', '-d', 'refs/remotes/origin/main']);
    const bad = commit({ 'src/core/a.ts': BAD }, 'bad');
    for (const remote of ['origin', 'https://example.com/x.git', '../there']) {
      const { code, said } = await run([`refs/heads/x ${bad} refs/heads/x ${ZERO}`], remote);
      expect(said).toContain('only the rules were checked and not the risk');
      expect(code).toBe(GATE_FIRED);
    }
  });

  it('is what is new when the history was changed', async () => {
    const old = commit({ 'src/old.ts': 'export const old = 1;\n' }, 'old');
    done(['reset', '-q', '--hard', first]);
    const main = commit({ 'src/main.ts': 'export const main = 1;\n' }, 'main');
    done(['update-ref', 'refs/remotes/origin/main', main]);
    const head = commit({ 'src/new.ts': 'export const fresh = 1;\n' }, 'new');
    const { said } = await run([`refs/heads/x ${head} refs/heads/x ${old}`]);
    expect(said).toContain('refs/heads/x: 1 changed file,');
    // Somebody else pushed a commit that is not here.
    const unknown = 'a'.repeat(40);
    expect((await run([`refs/heads/x ${head} refs/heads/x ${unknown}`])).said).toBe(said);
  });

  it('is nothing for what is deleted or is there already', async () => {
    const lines = [
      `(delete) ${ZERO} refs/heads/gone ${first}`,
      `refs/tags/v1 ${first} refs/tags/v1 ${ZERO}`,
    ];
    expect(await run(lines)).toEqual({ code: 0, said: '' });
    expect(await run([])).toEqual({ code: 0, said: '' });
  });

  it('is judged once for a branch and its tag, and a tag of something else is named', async () => {
    const bad = commit({ 'src/core/a.ts': BAD }, 'bad');
    done(['tag', '-a', 'v1', '-m', 'v1']);
    const blob = done(['rev-parse', 'HEAD:src/ui/b.ts']);
    const { code, said } = await run([
      `refs/heads/main ${bad} refs/heads/main ${first}`,
      `refs/tags/v1 ${done(['rev-parse', 'v1'])} refs/tags/v1 ${ZERO}`,
      `refs/tags/file ${blob} refs/tags/file ${ZERO}`,
      'HEAD~1 what',
    ]);
    expect(code).toBe(GATE_FIRED);
    expect(said.match(/CORE-NO-UI/g)).toHaveLength(1);
    expect(said).toContain('refs/tags/file is not a commit that Salidium can read.');
    expect(said).toContain('in a form that Salidium does not know');
  });

  it('takes rules that are not in git yet from the folder, and says when it cannot', async () => {
    done(['rm', '-q', '--cached', '.salidium/invariants.json']);
    done(['commit', '-qm', 'no rules']);
    const without = done(['rev-parse', 'HEAD']);
    write({ 'src/core/a.ts': BAD });
    done(['commit', '-qam', 'bad']);
    const since = (commit: string) =>
      `refs/heads/x ${done(['rev-parse', 'HEAD'])} refs/heads/x ${commit}`;
    const line = since(without);
    expect((await run([line])).code).toBe(GATE_FIRED);
    write({ '.salidium/invariants.json': '[{"id": quoted-text}]' });
    // A push that takes the rules out is still checked with them.
    expect((await run([since(first)])).code).toBe(GATE_FIRED);
    const { code, said } = await run([line]);
    expect(code).toBe(0);
    expect(said).toContain('The rules in .salidium/invariants.json were not checked:');
    expect(said).toContain('not every rule was checked.');
    expect(said).not.toContain('no rule is broken');
    expect(said.match(/invariants\.json/g)).toHaveLength(1);
    expect(said).not.toContain('quoted-');
  });

  it('does not say that no rule is broken when one could not be checked', async () => {
    const rule = { id: 'GONE', kind: 'layer-boundary', severity: 'must', description: 'one way' };
    const before = commit(
      {
        '.salidium/invariants.json': JSON.stringify({
          version: 1,
          rules: [{ ...rule, fromPrefix: 'src/no-such', forbiddenTargetPrefixes: ['src/ui'] }],
        }),
      },
      'a rule for a folder that is not there',
    );
    const head = commit({ 'src/plain.ts': 'export const plain = 1;\n' }, 'plain');
    const { code, said } = await run([`refs/heads/x ${head} refs/heads/x ${before}`]);
    expect(code).toBe(0);
    expect(said).toContain('not every rule was checked.');
    expect(said).toContain('GONE');
    expect(said).not.toContain('no rule is broken');
  });
});

describe('where hook install writes', () => {
  it('names the file, and asks before it writes to a folder that other repositories use', () => {
    const file = join(repo, '.git/hooks/pre-commit');
    expect(install('install', 'pre-commit').said).toContain(`pre-commit: created [${file}]`);
    expect(JSON.parse(install('install', 'pre-commit', '--json').said).entries).toEqual([
      { hook: 'pre-commit', status: 'unchanged', path: file },
    ]);

    const all = join(base, 'all-hooks');
    mkdirSync(all);
    done(['config', 'core.hooksPath', all]);
    const { code, said } = install('install', 'pre-commit');
    expect(code).toBe(1);
    expect(said).toMatch(/pre-commit: refused \(.*every repository.*--shared-hooks/);
    expect(said).toContain(`[${join(all, 'pre-commit')}]`);
    expect(existsSync(join(all, 'pre-commit'))).toBe(false);

    const asked = install('install', 'pre-commit', '--shared-hooks');
    expect(asked.said).toContain(`pre-commit: created [${join(all, 'pre-commit')}]`);
    expect(asked.said).toContain('Every repository that uses this folder gets the check.');
    expect(install('uninstall', 'pre-commit').said).toContain('pre-commit: removed');
    expect(existsSync(join(all, 'pre-commit'))).toBe(false);
  });

  it('says at once when the command that the hook starts is not installed', () => {
    let said = '';
    const io = { out: (text: string) => (said += text), err: (text: string) => (said += text) };
    const env = { HOME: home, PATH: '/usr/bin:/bin' };
    runHookCommand(['hook', 'install'], { home: join(home, 'state'), cwd: repo, io, env });
    expect(said).toContain('`npm install -g salidium`');
    expect(install('install').said).not.toContain('npm install');
  });
});
