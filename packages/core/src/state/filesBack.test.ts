import type { StoredEvent, ToolResult } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { createInitialState } from './createInitialState.ts';
import { wentWithFolder } from './filesBack.ts';
import { applyEvent } from './reducer.ts';
import type { RunState } from './runState.ts';

const ROOT = '/work/shop';
const PASS = ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n';

/** A command, with what it prints and its exit code, or a file that the edit tool changes, makes or drops. */
type Step =
  | string
  | [run: string, prints: string, exit?: number]
  | { edit: string }
  | { makes: string }
  | { drops: string }
  /** The record of this command lists all files that it changed. These are those that it removed. */
  | { run: string; prints: string; removed: string[] }
  /** This command begins in another folder than the session. */
  | { run: string; prints: string; from: string }
  /** Another call goes on while these run. */
  | { run: string; during: Step[] }
  /** Somebody has committed in the project, or it is on this branch when the session begins. */
  | { head: string; on?: string };

/**
 * `twice`: a hook tells each result before the transcript does. `early`: a hook of Codex tells it
 * without an exit code. `read back`: the state is stored and read again after each event.
 */
const WAYS = ['once', 'twice', 'early', 'read back', 'twice, read back'] as const;

function eventsOf(steps: readonly Step[], way: (typeof WAYS)[number]): StoredEvent[] {
  const program = way === 'early' ? 'codex' : 'claude-code';
  const b = new EventBuilder(`${program}:back`);
  const ended = (id: string, prints: string, exit: number, removed?: string[]): StoredEvent[] => {
    const files = removed?.map((path) => ({
      ...{ path: `${ROOT}/${path}`, change: 'delete' as const, applied: true },
      ...{ linesAdded: 0, linesRemoved: 3 },
    }));
    const printed = {
      ...{ outputExcerpt: prints, outputChars: prints.length, truncated: false },
      ...(files ? { changed: { files, complete: true as const } } : {}),
    };
    const result = (observation: 'explicit' | 'inferred-success' | 'unknown'): ToolResult => ({
      kind: 'command',
      exit: { observation, ...(observation === 'explicit' ? { code: exit } : {}) },
      ...printed,
    });
    const hooked = (event: StoredEvent): StoredEvent => ({
      ...event,
      id: `${event.id}:hook`,
      source: { provider: program, channel: 'hook' },
    });
    if (way === 'early')
      return [
        hooked(b.toolCompleted(id, 'Bash', result('unknown'))),
        b.toolCompleted(id, 'Bash', result('explicit'), exit !== 0),
      ];
    if (exit !== 0) return [b.toolFailed(id, 'Bash', `Exit code ${exit}\n${prints}`, exit)];
    const done = () => b.toolCompleted(id, 'Bash', result('inferred-success'));
    return way.startsWith('twice') ? [hooked(done()), done()] : [done()];
  };
  const tellSteps = (steps: readonly Step[], outer: string): StoredEvent[] =>
    steps.flatMap((step, nth) => {
      const id = `${outer}${nth}`;
      if (typeof step === 'object' && 'head' in step) {
        const begins = step.on ? { trigger: 'session.started', branch: step.on } : {};
        const git = { kind: 'git.snapshot', repoRoot: ROOT, head: step.head, ...begins };
        return [{ ...b.turnStarted(''), id: `git:${id}`, ...git } as StoredEvent];
      }
      if (typeof step === 'object' && 'during' in step) {
        const called = b.toolCalled(id, 'Bash', { kind: 'command', command: step.run });
        return [called, ...tellSteps(step.during, `${id}-`), ...ended(id, '', 0)];
      }
      if (typeof step === 'object' && 'from' in step) {
        const input = { kind: 'command' as const, command: step.run, cwd: step.from };
        return [b.toolCalled(id, 'Bash', input), ...ended(id, step.prints, 0)];
      }
      if (typeof step === 'object' && 'removed' in step) {
        const called = b.toolCalled(id, 'Bash', { kind: 'command', command: step.run });
        return [called, ...ended(id, step.prints, 0, step.removed)];
      }
      if (typeof step === 'object' && 'edit' in step)
        return b.edit(id, `${ROOT}/${step.edit}`, 3, 1);
      if (typeof step === 'object' && ('makes' in step || 'drops' in step)) {
        const [path, change] = 'makes' in step ? [step.makes, 'add'] : [step.drops, 'delete'];
        const lines = { linesAdded: 3, linesRemoved: 0, applied: true };
        const changes = [{ path: `${ROOT}/${path}`, change: change as 'add' | 'delete', ...lines }];
        return [b.toolCompleted(id, 'Edit', { kind: 'fileChanges', changes })];
      }
      const [command, prints = '', exit = 0] = typeof step === 'string' ? [step] : step;
      return [b.toolCalled(id, 'Bash', { kind: 'command', command }), ...ended(id, prints, exit)];
    });
  const started = [b.sessionStarted(ROOT), b.turnStarted('Work on the shop')];
  return [...started, ...tellSteps(steps, 'c')];
}

function stateOf(steps: readonly Step[], way: (typeof WAYS)[number]): RunState {
  const provider = way === 'early' ? 'codex' : 'claude-code';
  const sessionId = `${provider}:back`;
  let state = createInitialState({ sessionId, provider, providerSessionId: 'back', cwd: ROOT });
  for (const event of eventsOf(steps, way)) {
    applyEvent(state, event);
    if (way.endsWith('read back')) state = JSON.parse(JSON.stringify(state));
  }
  return state;
}

/** What the page says of each file: it is `there`, `gone`, one of both (`open`), or `perhaps` changed. */
function said(steps: readonly Step[], way: (typeof WAYS)[number] = 'once'): string[] {
  const state = stateOf(steps, way);
  return projectSession(state, Date.parse(state.lastEventAt ?? '') + 1000)
    .changes.files.map(({ path, kinds, inferred, mayHaveChanged = '' }) => {
      const isOpen = mayHaveChanged.includes('moved or removed');
      const fate = kinds.includes('delete')
        ? 'gone'
        : isOpen
          ? 'open'
          : inferred
            ? 'perhaps'
            : 'there';
      return `${path.replace(`${ROOT}/`, '')} ${fate}`;
    })
    .sort();
}

/** What is said of these steps, however their records come. */
const inEachWay = (steps: readonly Step[], expected: string[]) =>
  expect(Object.fromEntries(WAYS.map((way) => [way, said(steps, way)]))).toEqual(
    Object.fromEntries(WAYS.map((way) => [way, expected])),
  );

/** The same steps for as many files. */
const numbered = (count: number, steps: (file: string) => Step[]) =>
  Array.from({ length: count }, (_, nth) => steps(`t${nth}.mjs`)).flat();

const TOTAL = 'src/pay/total.ts';
const PAY = { edit: TOTAL };
const REMOVE = `rm ${TOTAL}`;
const MOVE = `mv ${TOTAL} src/sum.ts`;
const COMMIT = 'git add -A && git commit -qm x';

describe('a file that went, after a later command', () => {
  it.each<Step>([
    // A program can write what is missing.
    'npm run codegen',
    'npx turbo generate',
    'npm run build:gen',
    'npx turbo run lint codegen',
    'node scripts/prepare.mjs',
    'node scripts/gen-build.mjs',
    './scripts/generate.sh',
    'make codegen',
    'bun run codegen',
    'bun run scripts/prepare.ts',
    'bun x prisma generate',
    'deno task gen',
    'deno run -A prepare.ts',
    // What is in the folder or in the archive has names that nobody knows.
    'cp -r ../backup/pay src/',
    'cp -R ../backup/pay/ src/pay/',
    'cp "$OLD" src/pay/',
    'mv ~bob/pay/* src/pay/',
    'rsync -a ../backup/src/ src/',
    'tar xzf old.tgz',
    'patch -p1 < old.patch',
    // Git brings what the last commit has, or another one.
    'git checkout .',
    'git checkout -f main',
    'git checkout -b next main',
    'git switch main',
    'git restore .',
    'git checkout-index -a -f',
    'git read-tree -u --reset HEAD',
    'git ls-files -d | xargs git checkout --',
    'git reset --hard',
    'git stash',
    'git stash -u',
    'git apply -R old.patch',
    'git bisect start HEAD v1.0.0',
    'git pull --rebase',
    'git merge main',
    'git merge --abort',
    'git rebase --abort',
    'gh pr checkout 3',
  ])('may be there again: %s', (later) => {
    inEachWay([PAY, REMOVE, later], [`${TOTAL} open`]);
  });

  it.each<Step>([
    ['npm test', PASS],
    'npx tsc --noEmit',
    'npx prettier --write .',
    // They write their own files only.
    'npm run build',
    'npx turbo build',
    'npx turbo all',
    'node scripts/build.mjs',
    'make',
    'make -j8 all',
    'make install',
    'make -C web',
    'rake',
    'just',
    'bun run build',
    'bun install',
    'bun add zod',
    'deno task build',
    'deno compile main.ts',
    'python3 setup.py build',
    'npm run coverage',
    'npm version patch',
    'node --check src/index.ts',
    'npm install',
    'npm install zod',
    'npm install webpack-bundle-analyzer',
    'npm install codegen',
    'cargo build',
    'go get example.com/x',
    'rm -rf dist',
    'npm run clean',
    'npm run lint:fix',
    // These change what is there, and make nothing.
    [`sed -i '' s/a/b/ ${TOTAL}`, `sed: ${TOTAL}: No such file or directory`, 1],
    [`sed -i '' s/a/b/ ${TOTAL}; ls`, `sed: ${TOTAL}: No such file or directory\nsrc`],
    `perl -pi -e s/a/b/ ${TOTAL}`,
    `touch -c ${TOTAL}`,
    'git status --short',
    'git fetch',
    'git checkout -b next',
    'git switch -c next',
    'git stash list',
    'git restore src/b.ts',
    'git restore --staged .',
    'git push',
    'cd web && git checkout -- .',
    'cp "$OLD" docs/',
    // They say that they found nothing to do.
    ['git checkout .', 'Updated 0 paths from the index'],
    ['git stash', 'No local changes to save'],
    ['git stash pop', 'No stash entries found.', 1],
    ['git pull', 'Already up to date.'],
    ['git checkout main', "Already on 'main'"],
    ['git merge --abort', 'fatal: There is no merge to abort (MERGE_HEAD missing).', 128],
    ['npm run codegen', 'npm error Missing script: "codegen"', 1],
    // They did not run.
    ['[ -d web ] && git checkout -b next main', '', 1],
    ['cd web && npm run codegen', 'cd: no such file or directory: web', 1],
    [`cp no.ts ${TOTAL}; ls`, 'cp: no.ts: No such file or directory\nsrc'],
  ])('is still gone: %s', (later) => {
    const others = (lines: string[]) => lines.filter((line) => !line.startsWith('src/b.ts'));
    for (const way of WAYS)
      expect(others(said([PAY, REMOVE, later], way))).toEqual([`${TOTAL} gone`]);
  });

  it.each<Step>([
    `git restore ${TOTAL}`,
    `git checkout HEAD -- ${TOTAL}`,
    `cp ../backup/total.ts ${TOTAL}`,
    `ln -s ../b.ts ${TOTAL}`,
    `touch ${TOTAL}`,
  ])('is there again when a step surely put it there: %s', (later) => {
    inEachWay([PAY, REMOVE, later], [`${TOTAL} there`]);
  });

  it.each([
    `import os\np = '${TOTAL}'\nif os.path.exists(p):\n    open(p, 'w').write('x')`,
    `s = open('docs/a.md').read()\nfor f in ['${TOTAL}']:\n    s = s.replace(f, '')\nopen('docs/a.md', 'w').write(s)`,
  ])('may be there again when a script only names it: %#', (script) => {
    const run = `python3 - <<'E'\n${script}\nE`;
    for (const way of WAYS)
      expect(said([PAY, REMOVE, run], way)).toEqual(expect.arrayContaining([`${TOTAL} open`]));
  });

  it('may be there again when a script that wrote it failed later', () => {
    const run = `python3 - <<'E'\nopen('${TOTAL}', 'w').write('x')\nraise ValueError(1)\nE`;
    inEachWay([PAY, REMOVE, [run, '', 1]], [`${TOTAL} open`]);
  });

  it.each([
    `python3 -c "open('${TOTAL}','w').write('x')"`,
    `python3 -c "import os; open('${TOTAL}', 'w').write('x')"`,
    `python3 - <<'E'\nfrom pathlib import Path\nPath('${TOTAL}').write_text('x')\nE`,
    `python3 - <<'E'\nwith open('${TOTAL}', 'w') as f:\n    f.write('x')\nE`,
    `node -e "require('fs').writeFileSync('${TOTAL}', 'x')"`,
    `node - <<'E'\nconst fs = require('fs');\nfs.writeFileSync('${TOTAL}', 'x');\nE`,
  ])('is there again when a script wrote it in a line that waits for nothing: %s', (run) => {
    inEachWay([PAY, REMOVE, run], [`${TOTAL} there`]);
    inEachWay([PAY, `${REMOVE} && ${run}`], [`${TOTAL} there`]);
  });

  it.each([
    `python3 -c "import sys; sys.argv[1:] or sys.exit(); open('${TOTAL}','w').write('x')"`,
    `python3 - <<'E'\nif 0: open('${TOTAL}', 'w').write('x')\nE`,
    `python3 - <<'E'\ndef put():\n    open('${TOTAL}', 'w').write('x')\nE`,
    `python3 - <<'E'\ntext = '''\nopen('${TOTAL}', 'w')\n'''\ndef put():\n    open('${TOTAL}', 'w').write(text)\nE`,
    `node - <<'E'\nconst fs = require('fs');\nfunction put() {\nfs.writeFileSync('${TOTAL}', 'x');\n}\nE`,
  ])('may be there again when the line waits for something: %s', (run) => {
    expect(said([PAY, REMOVE, run])).toContain(`${TOTAL} open`);
    expect(said([PAY, `${REMOVE} && ${run}`])).toContain(`${TOTAL} open`);
  });

  it('is still gone when the line only stands in a text', () => {
    const text = `'''\nopen('${TOTAL}', 'w').write('x')\n'''`;
    const run = `python3 - <<'E'\nopen('docs/a.md', 'w').write(${text})\nE`;
    inEachWay([PAY, REMOVE, run], ['docs/a.md perhaps', `${TOTAL} gone`]);
  });

  it.each<[file: string, open: string[], gone: Step[]]>([
    ['package-lock.json', ['npm install', 'npm rm zod'], ['npm run lint', 'pnpm install']],
    ['pnpm-lock.yaml', ['pnpm install', 'pnpm rm zod'], ['npm install']],
    ['yarn.lock', ['yarn', 'yarn add zod'], ['yarn lint']],
    ['Cargo.lock', ['cargo build', 'cargo test'], ['cargo fmt']],
    ['uv.lock', ['uv add httpx', 'uv run pytest'], ['uv --version']],
    ['go.sum', ['go mod tidy'], ['go vet ./...']],
    // Tests write missing snapshots.
    [
      'src/__snapshots__/pay.test.ts.snap',
      ['npx vitest run', 'cargo insta accept'],
      ['npx tsc --noEmit', 'npx eslint .'],
    ],
    [
      'src/gen/client.ts',
      ['make', 'npx orval', 'mvn package', 'npm install'],
      [['npm test', PASS]],
    ],
  ])('may be written again by the tools that write such a file: %s', (file, open, gone) => {
    const after = (step: Step) => said([{ edit: file }, `rm ${file}`, step]);
    expect(open.map((run) => after([run, PASS]))).toEqual(open.map(() => [`${file} open`]));
    expect(gone.map(after)).toEqual(gone.map(() => [`${file} gone`]));
  });

  it('is not made by a generator when a command had written all of it', () => {
    const scratch = "cat > try.mjs <<'E'\nimport './src/pay/total.ts'\nE\nnode try.mjs";
    inEachWay([PAY, scratch, 'rm try.mjs', 'npm run codegen'], [`${TOTAL} there`, 'try.mjs gone']);
    const own = "cat > src/gen/a.ts <<'E'\nx\nE";
    inEachWay(
      [PAY, own, 'rm src/gen/a.ts', 'npm run build'],
      ['src/gen/a.ts open', `${TOTAL} there`],
    );
  });
});

it('is not asked about any more when another file took its name', () => {
  inEachWay(
    [PAY, { edit: 'src/a.ts' }, REMOVE, `mv src/a.ts ${TOTAL}`, 'npm run codegen'],
    [`${TOTAL} there`],
  );
});

describe('the check that a file that may be there again had', () => {
  const isDoubted = (run: string, went = REMOVE) => {
    const { unreadChanges = [], verifications } = stateOf([PAY, went, [run, PASS]], 'once');
    const [note, check] = [unreadChanges.findLast(({ goes }) => goes), verifications.at(-1)];
    return (note?.place ?? -1) > (check?.place ?? 0);
  };

  it('is from before the last step that may have done it', () => {
    expect(isDoubted('npm run codegen; npm test')).toBe(false);
    const abort = 'git merge --abort';
    for (const run of [`npm test; ${abort}`, `npm run codegen; npm test; ${abort}`])
      expect(isDoubted(run)).toBe(true);
    expect(isDoubted(`git checkout .; npm test; ${abort}`, MOVE)).toBe(true);
  });
});

describe('a file that went and was committed', () => {
  const DROP = `git rm -q ${TOTAL} && git commit -qm x`;

  it.each([
    'git reset --hard',
    'git reset --hard HEAD',
    'git checkout .',
    'git restore .',
    'git stash',
    'git clean -fd',
  ])('is not in the last commit: %s', (later) => {
    inEachWay([PAY, DROP, later], [`${TOTAL} gone`]);
    inEachWay([PAY, REMOVE, COMMIT, later], [`${TOTAL} gone`]);
    inEachWay([PAY, REMOVE, later], [`${TOTAL} ${/clean/.test(later) ? 'gone' : 'open'}`]);
  });

  it('is so only when the commit was made, and with what was staged for it', () => {
    const DROPS = `git rm -q ${TOTAL}`;
    const FAIL =
      ' FAIL  src/pay.test.ts > adds\n Test Files  1 failed (1)\n      Tests  1 failed (1)';
    const NO = `error TS2304: Cannot find name 'x'.`;
    const after = (...steps: Step[]) => inEachWay([PAY, ...steps], [`${TOTAL} gone`]);
    const open = (...steps: Step[]) => inEachWay([PAY, ...steps], [`${TOTAL} open`]);
    after(REMOVE, ['npm test && git add -A', PASS], 'git restore .');
    open(REMOVE, ['npm test && git add -A; ls', FAIL], 'git restore .');
    after(
      REMOVE,
      [`npx tsc --noEmit; npm test && git add -A; ls`, `src/a.ts(1,1): ${NO}\n${PASS}`],
      'git restore .',
    );
    after(
      REMOVE,
      [`npm test && git add -A; npx tsc --noEmit; ls`, `${PASS}src/a.ts(1,1): ${NO}`],
      'git restore .',
    );
    // Codex tells the commit also when a later step failed.
    const listing: Step = [
      'npm test && git add -A && git commit -m x && ls no',
      `${PASS}[main 1a2b3c4] x\nls: no: No such file or directory`,
      1,
    ];
    expect(said([PAY, REMOVE, listing, 'git reset --hard'], 'early')).toEqual([`${TOTAL} gone`]);
    open(COMMIT, REMOVE, 'git restore .');
    open(
      DROPS,
      ['git commit -m x', '[main 1a2b3c4] x'],
      ['git commit -m y src/b.ts', '[main 2a2b3c4] y'],
      'git reset --hard HEAD~1',
    );
    open(DROPS, ['git commit -m y src/b.ts', '[main 2a2b3c4] y'], 'git reset --hard');
    after(DROP, 'git reset -q', 'git restore .');
    // The end of a long command is not kept.
    const long = `git add -A && git commit -m "${'All of it. '.repeat(150)}" src/b.ts`;
    open(DROPS, long, 'git reset --hard');
  });

  it('is asked about again when it is not staged any more', () => {
    inEachWay(
      [PAY, `git rm -q ${TOTAL}`, 'git restore .', 'git restore --staged .', 'git restore .'],
      [`${TOTAL} open`],
    );
  });

  it('is followed in the order in which the calls began', () => {
    const steps: Step[] = [PAY, `git rm -q ${TOTAL}`];
    const commit = (during: Step[]) => ({ run: 'git commit -qm x', during });
    inEachWay([...steps, commit(['git checkout .']), 'git reset --hard'], [`${TOTAL} gone`]);
    const add = { run: 'git add -A', during: ['git restore --staged .', 'git restore docs'] };
    inEachWay([PAY, REMOVE, add, 'git restore .'], [`${TOTAL} open`]);
  });

  it('is in another commit', () => {
    for (const later of ['git reset --hard HEAD~1', 'git revert HEAD', 'git checkout main'])
      inEachWay([PAY, DROP, later], [`${TOTAL} open`]);
    // Then the last commit is the one from before.
    inEachWay([PAY, DROP, 'git reset --soft HEAD~1', 'git reset --hard'], [`${TOTAL} open`]);
  });

  it('is staged for a restore, but not for a reset', () => {
    const staged = [PAY, `git rm -q ${TOTAL}`];
    inEachWay([...staged, 'git restore .'], [`${TOTAL} gone`]);
    inEachWay([...staged, 'git checkout .'], [`${TOTAL} gone`]);
    inEachWay([...staged, 'git reset --hard'], [`${TOTAL} open`]);
    inEachWay([...staged, 'git restore --staged .', 'git restore .'], [`${TOTAL} open`]);
    inEachWay([PAY, REMOVE, 'git add src', 'git restore .'], [`${TOTAL} gone`]);
    inEachWay([PAY, REMOVE, 'git add docs', 'git restore .'], [`${TOTAL} open`]);
  });
});

describe('a file that Git put away for a while', () => {
  it('is as it was after the stash is back', () => {
    const POP = 'git stash pop';
    inEachWay([PAY, REMOVE, 'git stash', POP], [`${TOTAL} gone`]);
    inEachWay([PAY, REMOVE, ['git stash; npm test; git stash pop', PASS]], [`${TOTAL} gone`]);
    inEachWay([PAY, `git ${MOVE}`, 'git stash', POP], ['src/sum.ts there']);
    const { turns } = stateOf([PAY, `git ${MOVE}`, 'git stash', POP], 'once');
    expect(turns.map(({ filesTouched }) => filesTouched)).toEqual([[`${ROOT}/src/sum.ts`]]);
    // Nobody knows whether this one had moved before the stash.
    const written = ['echo 1 > src/pay/x.ts', 'mv src/pay src/bill; git stash', POP];
    const both = ['src/bill/x.ts perhaps', 'src/pay/x.ts perhaps'];
    inEachWay([{ edit: 'a.md' }, 'rm a.md', ...written], ['a.md gone', ...both]);
    inEachWay([PAY, REMOVE, `git stash; ${POP} 2>/dev/null; ls`], [`${TOTAL} open`]);
    // One stash is left.
    inEachWay([PAY, REMOVE, `git stash; git stash; ${POP}`], [`${TOTAL} open`]);
    inEachWay([PAY, REMOVE, 'git stash', 'git stash', POP], [`${TOTAL} open`]);
    inEachWay([PAY, REMOVE, 'git stash', 'git stash drop', POP], [`${TOTAL} open`]);
    inEachWay([PAY, REMOVE, 'git stash', `${POP} 2>/dev/null; ls`], [`${TOTAL} open`]);
    // What was made before the stash comes out of it, and what was made after it was there anyway.
    inEachWay([PAY, REMOVE, 'npm run codegen; git stash', POP], [`${TOTAL} open`]);
    inEachWay([PAY, REMOVE, ['npm test; git stash', PASS], POP], [`${TOTAL} gone`]);
    inEachWay([PAY, REMOVE, 'git stash; npm run codegen', POP], [`${TOTAL} gone`]);
    const copied = [`${TOTAL} perhaps`, 'src/sum.ts there'];
    inEachWay([PAY, MOVE, 'git checkout .; git stash', POP], copied);
    inEachWay([PAY, MOVE, 'git stash; git switch next', POP], copied);
    const lost = [`${TOTAL} perhaps`, 'src/sum.ts open'];
    inEachWay([PAY, `git ${MOVE}`, 'git checkout main; git stash', POP], lost);
    // The second one took nothing.
    const NONE = 'No local changes to save';
    inEachWay([PAY, REMOVE, 'git stash', ['git stash; ls', NONE], POP], [`${TOTAL} gone`]);
    // Which of the two took nothing is not said.
    inEachWay([PAY, REMOVE, ['git stash; git stash', NONE]], [`${TOTAL} open`]);
  });

  it('may come out of the stash when it went after that', () => {
    const POP = 'git stash pop';
    inEachWay([PAY, 'git stash', REMOVE, POP], [`${TOTAL} open`]);
    inEachWay([PAY, 'git stash', MOVE, POP], [`${TOTAL} perhaps`, 'src/sum.ts there']);
    inEachWay([PAY, 'git stash', POP, REMOVE], [`${TOTAL} gone`]);
    // It was written again.
    inEachWay([PAY, REMOVE, 'git stash', PAY, POP], [`${TOTAL} there`]);
    const twice = [PAY, 'git stash', MOVE, 'mv src/sum.ts src/b.ts', POP];
    inEachWay(twice, ['src/b.ts there', `${TOTAL} perhaps`, 'src/sum.ts perhaps']);
    inEachWay(
      [PAY, 'git stash', `git ${MOVE}`, COMMIT, POP],
      [`${TOTAL} perhaps`, 'src/sum.ts there'],
    );
    const steps = [PAY, 'git stash', MOVE, 'git stash', POP];
    inEachWay(steps, ['src/sum.ts there']);
    inEachWay([...steps, POP], [`${TOTAL} perhaps`, 'src/sum.ts there']);
  });
});

describe('a file that moved, after a later command', () => {
  it('stands beside the old one that Git put back', () => {
    // Git does not know the new name, so it leaves the file there.
    for (const later of ['git restore .', 'git checkout .', 'git reset --hard', 'git stash'])
      inEachWay([PAY, MOVE, later], [`${TOTAL} perhaps`, 'src/sum.ts there']);
    for (const later of ['git reset --hard', 'git stash', 'git checkout -f main'])
      inEachWay([PAY, `git ${MOVE}`, later], [`${TOTAL} perhaps`, 'src/sum.ts open']);
    // One of them puts it aside, and the other one does not bring it back.
    for (const both of ['git stash -u; git checkout .', 'git checkout .; git stash -u'])
      inEachWay([PAY, MOVE, both], [`${TOTAL} perhaps`, 'src/sum.ts open']);
    for (const later of ['git restore .', 'git checkout .', 'npm run build', 'git status'])
      inEachWay([PAY, `git ${MOVE}`, later], ['src/sum.ts there']);
  });

  it('has one name when only commands wrote it, too', () => {
    const written = ['echo 1 > src/pay/x.ts', 'mv src/pay src/bill'];
    inEachWay([{ edit: 'a.md' }, ...written], ['a.md there', 'src/bill/x.ts perhaps']);
    const back = [{ edit: 'a.md' }, ...written, 'mv src/bill src/pay'];
    inEachWay(back, ['a.md there', 'src/pay/x.ts perhaps']);
  });

  it('has its old one too when the command that puts it back names it', () => {
    const both = [`${TOTAL} perhaps`, 'src/sum.ts there'];
    inEachWay([PAY, MOVE, 'cp -R ../old/total.ts ../old/tax src/pay/'], both);
  });

  it('has its old one again when that is a link to it', () => {
    const linked = [{ edit: 'CLAUDE.md' }, 'mv CLAUDE.md AGENTS.md', 'ln -s AGENTS.md CLAUDE.md'];
    inEachWay(linked, ['AGENTS.md there', 'CLAUDE.md perhaps']);
    inEachWay([{ edit: 'CLAUDE.md' }, 'ln -s CLAUDE.md AGENTS.md'], ['CLAUDE.md there']);
  });

  it('may be in its old folder too when that was copied back', () => {
    const moved = [PAY, 'mv src/pay src/bill'];
    for (const copy of ['cp -R src/bill src/pay', 'cp -R src/bill/ src/pay/'])
      inEachWay([...moved, copy], ['src/bill/total.ts there', `${TOTAL} perhaps`]);
    for (const copy of ['cp -R src/tax src/pay', 'cp -R src/bill docs'])
      inEachWay([...moved, copy], ['src/bill/total.ts there']);
  });

  it('may be lost although another file has its old name', () => {
    const steps = [PAY, `git ${MOVE}`, { edit: TOTAL }];
    inEachWay([...steps, 'git stash'], [`${TOTAL} there`, 'src/sum.ts open']);
    inEachWay([...steps, 'git restore .'], [`${TOTAL} there`, 'src/sum.ts there']);
  });

  it('had no name that a failed move gives it', () => {
    const failed: Step = [
      'mv src/no.ts src/sum.ts; ls',
      'mv: rename src/no.ts to src/sum.ts: No such file or directory\nsrc',
    ];
    inEachWay([PAY, MOVE, failed, 'git restore .'], [`${TOTAL} perhaps`, 'src/sum.ts there']);
    const twice: Step = [
      `${MOVE}; mv ${TOTAL} src/b.ts; ls`,
      `mv: rename ${TOTAL} to src/b.ts: No such file or directory\nsrc`,
    ];
    inEachWay([PAY, twice, 'git restore .'], [`${TOTAL} perhaps`, 'src/sum.ts there']);
  });

  it('has its new name in the last commit', () => {
    for (const later of ['git restore .', 'git reset --hard', 'git stash'])
      inEachWay([PAY, `git ${MOVE}`, COMMIT, later], ['src/sum.ts there']);
    inEachWay(
      [PAY, `git ${MOVE}`, COMMIT, 'git reset --hard HEAD~1'],
      [`${TOTAL} perhaps`, 'src/sum.ts open'],
    );
  });

  it('is followed by the newest move, of itself or of its folder', () => {
    const moves = ['mkdir -p src/bill', 'mv src/a.ts src/bill/a.ts', 'mv src/bill src/pay', COMMIT];
    inEachWay(
      [{ edit: 'src/a.ts' }, ...moves, 'mv src/pay src/bill', 'git restore .'],
      ['src/bill/a.ts there', 'src/pay/a.ts perhaps'],
    );
  });

  it('may be back with its folder, wherever that lay', () => {
    const [into, back] = [['mkdir -p src/old', 'mv src/pay src/old'], 'git checkout .'];
    inEachWay([PAY, ...into], ['src/old/pay/total.ts there']);
    inEachWay([PAY, ...into, back], ['src/old/pay/total.ts there', `${TOTAL} perhaps`]);
    inEachWay([PAY, 'mv src/pay src/bill', back], ['src/bill/total.ts there', `${TOTAL} perhaps`]);
  });
});

describe('a folder that was put aside', () => {
  it.each<[string, string]>([
    ['mv src/pay ../aside', 'mv ../aside src/pay'],
    ['mv src/pay ../', 'mv ../pay src/'],
    ['mv src/pay src/old', 'mv src/old src/pay'],
    ['mkdir -p src/old && mv src/pay src/old/', 'mv src/old/pay src/pay'],
    ['git mv src/pay src/old', 'git mv src/old src/pay'],
  ])('is there again with its files: %s, %s', (away, back) => {
    inEachWay([PAY, away, ['npm test', PASS], back], [`${TOTAL} there`]);
    expect(said([PAY, away])).not.toContain(`${TOTAL} there`);
  });

  it('is there again in the same command', () => {
    const run = 'mv src/pay ../aside && npm test; mv ../aside src/pay';
    inEachWay([PAY, [run, PASS]], [`${TOTAL} there`]);
  });
});

describe('a file that was made here and went', () => {
  const [OWN, DROP] = [{ makes: 'src/try.ts' }, 'rm src/try.ts'];

  it('may be there again only when Git had it', () => {
    for (const later of ['git restore .', 'git checkout .', 'git reset --hard', 'npm run codegen'])
      inEachWay([PAY, OWN, DROP, later], [`${TOTAL} there`]);
    inEachWay([PAY, COMMIT, OWN, DROP, 'git restore .'], [`${TOTAL} there`]);
    inEachWay([PAY, OWN, COMMIT, DROP, 'git restore .'], [`${TOTAL} there`, 'src/try.ts open']);
    inEachWay(
      [PAY, OWN, 'git add -A', DROP, 'git restore .'],
      [`${TOTAL} there`, 'src/try.ts open'],
    );
    inEachWay([PAY, OWN, 'git add -A', DROP, 'git reset --hard'], [`${TOTAL} there`]);
    inEachWay([PAY, OWN, 'git add src/pay', DROP, 'git restore .'], [`${TOTAL} there`]);
    inEachWay([PAY, OWN, DROP, COMMIT, 'git restore .'], [`${TOTAL} there`]);
  });

  it('was in a commit whose push was refused', () => {
    const made = '[main 1a2b3c4] x\n 1 file changed, 3 insertions(+)\n';
    const refused = [
      "error: failed to push some refs to '../shop.git'",
      'fatal: The current branch main has no upstream branch.',
      "fatal: unable to access 'https://example.com/shop.git/': Could not resolve host",
    ];
    for (const says of refused)
      inEachWay(
        [
          { makes: 'src/new.ts' },
          ['git add -A && git commit -m x && git push', `${made}${says}\n`, 1],
          'rm src/new.ts && git stash',
        ],
        ['src/new.ts open'],
      );
    // What Git says of the step that stages is no matter of the push.
    inEachWay(
      [
        { makes: 'src/new.ts' },
        ['git add src/nwe.ts; git commit -am x && git push', `fatal: pathspec\n${made}`, 1],
        'rm src/new.ts && git stash',
      ],
      [],
    );
  });

  it('counts for a check only while it may be there', () => {
    const isOutdated = (steps: readonly Step[]) =>
      WAYS.map((way) => stateOf(steps, way).verifications.at(-1)?.stale);
    const all = (answer: boolean) => WAYS.map(() => answer);
    const TESTS: Step = ['npm test', PASS];
    expect(isOutdated([PAY, OWN, COMMIT, TESTS, DROP])).toEqual(all(false));
    const back = [PAY, OWN, COMMIT, TESTS, DROP, 'git restore .'];
    expect(isOutdated(back)).toEqual(all(true));
    const shows: Step = ['git status --short', ` D ${OWN.makes}`];
    expect(isOutdated([...back, shows])).toEqual(all(false));
    // No file with a record is left, so what a command wrote counts.
    const none = [OWN, COMMIT, DROP, 'git stash', 'git stash pop', TESTS];
    expect(isOutdated(none)).toEqual(all(false));
    expect(isOutdated([...none, 'echo 1 > src/b.ts'])).toEqual(all(true));
  });

  it('may have been committed by somebody else', () => {
    const [first, second] = [{ head: 'a'.repeat(40) }, { head: 'b'.repeat(40) }];
    const back = 'git restore .';
    inEachWay([PAY, first, OWN, second, DROP, back], [`${TOTAL} there`, 'src/try.ts open']);
    inEachWay([PAY, first, second, OWN, DROP, back], [`${TOTAL} there`]);
    inEachWay([PAY, first, OWN, DROP, second, back], [`${TOTAL} there`]);
  });
});

describe('a folder that another one is moved to', () => {
  const FOLDER = 'mv src/pay src/bill';

  it('is there when a step has shown it', () => {
    inEachWay([PAY, 'mkdir -p src/bill', FOLDER], ['src/bill/pay/total.ts there']);
    inEachWay([PAY, 'mkdir -p src/bill/a', FOLDER], ['src/bill/pay/total.ts there']);
    const out = [PAY, { edit: 'src/a.ts' }, 'mv src/bill/a.ts src/b.ts', FOLDER];
    inEachWay(out, ['src/a.ts there', 'src/b.ts perhaps', 'src/bill/pay/total.ts there']);
  });

  it('gets its name when it is not known to be there', () => {
    inEachWay([PAY, FOLDER], ['src/bill/total.ts there']);
    inEachWay([PAY, 'mkdir -p src/bill', 'rmdir src/bill', FOLDER], ['src/bill/total.ts there']);
    inEachWay([PAY, 'mkdir -p src/bill', 'rm -rf src/bill', FOLDER], ['src/bill/total.ts there']);
    // That a folder in it was to go does not say that it was there.
    inEachWay([PAY, 'rm -rf src/bill/old', FOLDER], ['src/bill/total.ts there']);
    const other = 'mv src/c/a.ts src/b.ts';
    inEachWay([PAY, other, FOLDER], ['src/b.ts perhaps', 'src/bill/total.ts there']);
    // What a step behind it writes into it was told with the first record.
    const [write, written] = ['echo x > src/bill/b.ts', 'src/bill/b.ts perhaps'];
    inEachWay([PAY, `${FOLDER} && ${write}`], [written, 'src/bill/total.ts there']);
    inEachWay([PAY, `${FOLDER}/ && ${write}`], [written, `${TOTAL} gone`]);
  });

  it('may be there when a step may have made it, or a file lay in it', () => {
    const failed: Step = ['npm test && mkdir -p src/bill && git restore docs', '', 1];
    inEachWay(
      [PAY, { edit: 'docs/a.md' }, 'rm docs/a.md', failed, FOLDER],
      ['docs/a.md gone', `${TOTAL} open`],
    );
    inEachWay(
      [PAY, ['mkdir src/bill/x', 'mkdir: src/bill: No such file or directory', 1], FOLDER],
      [`${TOTAL} open`],
    );
    inEachWay(
      [PAY, `cp ../a.ts src/bill/a.ts && ${FOLDER}`],
      ['src/bill/a.ts perhaps', `${TOTAL} open`],
    );
    // It lay there before the command that writes it once more.
    const again = 'echo x > src/bill/b.ts';
    inEachWay([PAY, again, `${FOLDER} && ${again}`], ['src/bill/b.ts perhaps', `${TOTAL} open`]);
    const missing: Step = [
      `mv x.ts src/bill/a.ts; ${FOLDER}`,
      'mv: x.ts: No such file or directory',
    ];
    inEachWay([PAY, missing], ['src/bill/total.ts there']);
    for (const went of ['rm src/bill/tax.ts', 'git rm -q src/bill/tax.ts'])
      expect(said([PAY, { edit: 'src/bill/tax.ts' }, went, FOLDER])).toEqual([
        // The folder that came can hold one of that name.
        'src/bill/tax.ts open',
        `${TOTAL} open`,
      ]);
  });
});

it('says of a file without an ending that it may have gone with its name', () => {
  const run = { edit: 'bin/run' };
  for (const step of ['mv bin/run bin/start', 'mv bin/run bin/old/', 'npx rimraf bin/run'])
    inEachWay([run, step], ['bin/run open']);
  inEachWay([run, 'rm bin/run', 'mv bin/run bin/start'], ['bin/run gone']);
  inEachWay([PAY, 'npx rimraf src/pay'], [`${TOTAL} open`]);
});

it('says no more than the names when every file of a folder is known', () => {
  for (const way of WAYS) {
    const all = stateOf([PAY, 'mv src/pay src/bill'], way);
    expect(all.unreadChanges ?? []).toEqual([]);
  }
});

it('says the same of a state that was stored and read again', () => {
  const steps = ['src/b.ts', 'src/a.ts', 'src/c.ts'].map((edit) => ({ edit }));
  const removed = ['rm src/c.ts', 'rm src/b.ts', 'mv src/a.ts src/d.ts', 'git checkout .'];
  const [once, read] = (['once', 'read back'] as const).map((way) =>
    stateOf([...steps, ...removed], way),
  );
  expect(JSON.parse(JSON.stringify(once))).toEqual(read);
});

describe('a folder that another one is moved to, after a move that nobody can prove', () => {
  const AWAY = 'mv src/pay src/b/';

  it.each<Step>([
    'mv src/b/x src/b/y 2>/dev/null; ls',
    '[ -d src/b ] && mv src/b/x src/b/y; ls',
    ['mv src/b/x src/b/y; ls', 'mv: src/b/x: No such file or directory'],
    ['mv src/b/x src/b/y', 'mv: src/b/x: No such file or directory', 1],
  ])('may not be there: %s', (step) => {
    // It went from its place, and nobody knows whether to `src/b` or to `src/b/pay`.
    inEachWay([PAY, step, AWAY], [`${TOTAL} gone`]);
    inEachWay([PAY, step, `${AWAY} 2>/dev/null`], [`${TOTAL} gone`]);
  });

  it('may have gone itself', () => {
    const quiet = 'mv src/b ../x 2>/dev/null; ls';
    inEachWay([PAY, 'mkdir src/b', quiet, AWAY], [`${TOTAL} gone`]);
    inEachWay([PAY, 'mkdir src/b', quiet, 'mv src/pay src/b'], [`${TOTAL} open`]);
    inEachWay([PAY, 'mkdir src/b', 'mv src/b ../x', AWAY], ['src/b/total.ts there']);
    const failed: Step = ['mv src/b ../x; npx tsc --noEmit', 'a.ts(1,1): error TS2304: x', 2];
    inEachWay([PAY, 'mkdir src/b', failed, AWAY], ['src/b/total.ts there']);
  });

  it('is there when a move out of it surely passed', () => {
    inEachWay([PAY, 'mv src/b/x src/b/y', AWAY], ['src/b/pay/total.ts there']);
    inEachWay([PAY, `mv src/b/x src/b/y && ${AWAY}`], ['src/b/pay/total.ts there']);
  });
});

describe('a file whose folder moves away and back', () => {
  const [AWAY, BACK] = ['mv src/pay src/a/', 'mv src/a/pay src/pay'];
  const [OUT, HOME] = ['mv src/pay ../bill', 'mv ../bill src/pay'];

  it('is as it was before', () => {
    for (const steps of [[AWAY, BACK], [`${AWAY} && ${BACK}`], [OUT, HOME], [`${OUT} && ${HOME}`]])
      inEachWay([PAY, ...steps], [`${TOTAL} there`]);
    for (const steps of [[AWAY, BACK], [`${AWAY} && ${BACK}`], [OUT, HOME], [`${OUT} && ${HOME}`]])
      inEachWay([PAY, REMOVE, ...steps], [`${TOTAL} gone`]);
  });

  it('does not come back with a folder that is not there, or may be another', () => {
    const missing: Step = [`${BACK}; ls`, 'mv: src/a/pay: No such file or directory'];
    inEachWay([PAY, AWAY, missing], [`${TOTAL} gone`]);
    // `src/a` is the folder itself, or holds it.
    inEachWay([PAY, AWAY, 'mv src/a src/pay'], [`${TOTAL} open`]);
    inEachWay([PAY, AWAY, `${BACK} 2>/dev/null; ls`], [`${TOTAL} open`]);
  });

  it('does not come back when a step took it before its folder', () => {
    for (const [away, back] of [
      [AWAY, BACK],
      [OUT, HOME],
      ['mv src/pay src/bill', 'mv src/bill src/pay'],
    ]) {
      inEachWay([PAY, `${REMOVE} && ${away} && ${back}`], [`${TOTAL} gone`]);
      inEachWay([PAY, `${REMOVE} && ${away}`, `${back}`], [`${TOTAL} gone`]);
    }
  });

  it('does not come back when it went from there', () => {
    const there = 'src/a/pay/total.ts';
    const both = [`${there} gone`, `${TOTAL} gone`];
    inEachWay([PAY, `${AWAY} && rm ${there} && ${BACK}`], both);
    inEachWay([PAY, `${AWAY} && rm ${there}`, BACK], both);
    inEachWay([PAY, AWAY, `rm ${there}`, BACK], both);
    inEachWay([PAY, `${OUT} && rm ../bill/total.ts && ${HOME}`], ['/work/bill/total.ts gone']);
    const moved = `mv ${there} src/x.ts`;
    inEachWay([PAY, `${AWAY} && ${moved} && ${BACK}`], [`${TOTAL} gone`, 'src/x.ts perhaps']);
    inEachWay([PAY, AWAY, moved, BACK], [`${TOTAL} open`, 'src/x.ts perhaps']);
  });

  it('may not be there when a step may have taken it', () => {
    const quiet = '2>/dev/null; ls';
    for (const [away, back] of [
      [AWAY, BACK],
      [OUT, HOME],
    ]) {
      inEachWay([PAY, `${REMOVE} ${quiet}; ${away} && ${back}`], [`${TOTAL} open`]);
      inEachWay([PAY, `${REMOVE} ${quiet}; ${away}`, `${back}`], [`${TOTAL} open`]);
      inEachWay([PAY, `${REMOVE} ${quiet}`, `${away}`, `${back}`], [`${TOTAL} open`]);
    }
    inEachWay([PAY, AWAY, `rm src/a/pay/total.ts ${quiet}`, BACK], [`${TOTAL} open`]);
    const between = `${OUT} && rm ../bill/total.ts ${quiet}; ${HOME}`;
    inEachWay([PAY, between], ['/work/bill/total.ts open', `${TOTAL} open`]);
    const itself = `mv ${TOTAL} src/x.ts`;
    inEachWay([PAY, `${itself} ${quiet}; ${OUT}`], ['/work/bill/total.ts open']);
    const missing: Step = [`${itself}; ${OUT}`, `mv: ${TOTAL}: No such file or directory`];
    inEachWay([PAY, missing], ['/work/bill/total.ts open']);
    // Another file says nothing of it.
    const other = `${OUT} && rm src/q.ts ${quiet}; ${HOME}`;
    inEachWay([PAY, other], [`${TOTAL} there`, 'src/q.ts open']);
    const inside = `${AWAY} && rm src/a/pay/total.ts ${quiet}; ${BACK}`;
    expect(said([PAY, inside])).toContain(`${TOTAL} open`);
  });

  it('goes with it when a step has put it there again', () => {
    const copy = `cp ../a.ts ${TOTAL}`;
    const move = 'mv src/pay src/bill';
    inEachWay([PAY, `${REMOVE}; ${copy}; ${move}`], ['src/bill/total.ts there']);
    inEachWay([PAY, REMOVE, `${copy}; ${move}`], ['src/bill/total.ts there']);
    inEachWay([PAY, REMOVE, `${copy} 2>/dev/null; ${move}`], [`${TOTAL} open`]);
    const both = ['src/bill/total.ts there', 'src/pay/b.ts perhaps'];
    inEachWay([PAY, `${move}; mkdir src/pay; cp ../a.ts src/pay/b.ts`], both);
    const inside = ['src/bill/b.ts perhaps', 'src/bill/total.ts there'];
    inEachWay([PAY, `cp ../a.ts src/pay/b.ts; ${move}`], inside);
  });
});

describe('a doubt about a file', () => {
  it('is about its own name when nobody knows whether it has another now', () => {
    inEachWay([PAY, MOVE, 'mv src/sum.ts src/z.ts 2>/dev/null; ls'], ['src/sum.ts open']);
    const back = `mv src/sum.ts ${TOTAL} 2>/dev/null; ls`;
    inEachWay([PAY, `${MOVE}; ${back}`], [`${TOTAL} open`]);
    inEachWay([PAY, `${MOVE} 2>/dev/null; ${back}`], [`${TOTAL} open`]);
    // The first record has given the file its other name by then.
    const once = `${MOVE} && ${REMOVE} 2>/dev/null; ls`;
    inEachWay([PAY, once], [`${TOTAL} open`, 'src/sum.ts there']);
    const other = `${MOVE}; mv q.ts src/z.ts 2>/dev/null; ls`;
    inEachWay([PAY, other], ['src/sum.ts there', 'src/z.ts perhaps']);
  });

  it('is not about a move any more when the file may have its first name again', () => {
    for (const [way, quiet] of WAYS.flatMap((way) =>
      ['', ' 2>/dev/null; ls'].map((q) => [way, q] as const),
    )) {
      const { files } = stateOf([PAY, MOVE, `mv src/sum.ts ${TOTAL}${quiet}`], way);
      expect(Object.values(files).map(({ path, kinds }) => [path, kinds])).toEqual([
        [`${ROOT}/${TOTAL}`, ['update']],
      ]);
    }
  });

  it('stays when the record of the command comes a second time', () => {
    const git = 'git add -A && git commit -qm x && git stash';
    const copy = `cp ../a.ts ${TOTAL} 2>/dev/null; ls`;
    const none = 'mv: rename src/pay to src/bill/pay: No such file or directory\nbill';
    const runs: Step[] = [
      `mv src/pay/ src/bill/\n${git}`,
      `${REMOVE}; ${copy}`,
      ['mv src/pay/ src/bill/; mv src/pay src/bill; ls src', none],
    ];
    for (const run of runs) inEachWay([PAY, run], [`${TOTAL} open`]);
  });

  it('is told once, however the records of the command come', () => {
    const told = (steps: readonly Step[]) =>
      WAYS.map((way) =>
        stateOf(steps, way)
          .unreadChanges?.map(({ what }) => what)
          .sort(),
      );
    const folder = 'a command that moved a folder';
    expect(told([PAY, 'mv lib/old lib/new'])).toEqual(WAYS.map(() => [folder]));
    const both = ['a command on src/tax/[ab].ts', 'rm'];
    expect(told([PAY, 'rm src/tax/[ab].ts "$OTHER"'])).toEqual(WAYS.map(() => both));
  });

  it('goes along when its folder moves', () => {
    const steps = [PAY, { edit: 'src/pay/tax.ts' }, 'rm src/pay/tax.ts', 'npm run codegen'];
    inEachWay(
      [...steps, 'mv src/pay src/bill'],
      ['src/bill/tax.ts open', 'src/bill/total.ts there'],
    );
  });

  it('is about no other file of that folder, and ends with a new change', () => {
    const tried = 'rm src/pay/tax.ts 2>/dev/null; ls';
    const steps = [PAY, { edit: 'src/pay/tax.ts' }];
    inEachWay(
      [...steps, `${tried}; mv src/pay src/bill`],
      ['src/bill/tax.ts open', 'src/bill/total.ts there'],
    );
    inEachWay(
      [...steps, tried, { edit: 'src/pay/tax.ts' }, 'mv src/pay src/bill'],
      ['src/bill/tax.ts there', 'src/bill/total.ts there'],
    );
  });

  it('ends when it is surely there, or surely gone', () => {
    inEachWay([PAY, REMOVE, 'git reset --hard', MOVE], ['src/sum.ts there']);
    inEachWay([PAY, REMOVE, `git reset --hard; ${MOVE}`], ['src/sum.ts there']);
    const steps = [PAY, REMOVE, 'npm run codegen'];
    inEachWay([...steps, `cp ../a.ts ${TOTAL}`], [`${TOTAL} there`]);
    for (const run of [REMOVE, MOVE, 'mv src/pay src/bill'])
      inEachWay([PAY, `${run} 2>/dev/null; cp ../a.ts ${TOTAL}`], [`${TOTAL} there`]);
    inEachWay([PAY, REMOVE, `sed -i '' s/a/b/ ${TOTAL}`], [`${TOTAL} there`]);
    const quiet = `sed -i '' s/a/b/ ${TOTAL} 2>/dev/null`;
    inEachWay([PAY, REMOVE, `${quiet}; ${quiet}; ls`], [`${TOTAL} gone`]);
    const copy = 'cp ../a.ts src/b.ts';
    inEachWay([copy, 'rm src/b.ts', copy], ['src/b.ts perhaps']);
    inEachWay([copy, 'rm src/b.ts', `${copy} 2>/dev/null; ls`], ['src/b.ts open']);
    const two = [PAY, { edit: 'src/tax.ts' }, `rm ${TOTAL} src/tax.ts`, 'npm run codegen'];
    inEachWay([...two, `cp ../a.ts ${TOTAL}`], [`${TOTAL} there`, 'src/tax.ts open']);
    inEachWay([...steps, `rm -f ${TOTAL}`], [`${TOTAL} gone`]);
  });
});

it.each<[string, sizes: [number, number], most: number, (count: number) => Step[]]>([
  // Each kind of step asks a file that went once. All of them each time would be 64 times as much.
  [
    'stashes',
    [200, 1600],
    40,
    (count) => numbered(count, (file) => [{ makes: file }, `rm ${file}`, 'git stash']),
  ],
  // Each return asks all of them, 16 times as much, and it was 48 when each one judged the runs again.
  [
    'returns to a branch',
    [50, 200],
    26,
    (count) => [
      ...numbered(2 * count, (file) => [{ edit: file }]),
      ...numbered(count, (file) => [
        [`git rm -q ${file} && git commit -m x`, '[main 1a2b3c4] x'],
        'git checkout next',
        ['npm test', PASS],
        'git checkout main',
      ]),
    ],
  ],
])('follows the files that went in a long session as in a short one: %s', (_, sizes, most, all) => {
  const spent = (count: number) => {
    const events = eventsOf(all(count), 'once');
    const start = { sessionId: 'claude-code:back', provider: 'claude-code' as const };
    const state = createInitialState({ ...start, providerSessionId: 'back', cwd: ROOT });
    const before = process.cpuUsage();
    for (const event of events) applyEvent(state, event);
    const { user, system } = process.cpuUsage(before);
    return user + system;
  };
  const least = (count: number) => Math.min(spent(count), spent(count), spent(count));
  const [few, many] = sizes;
  expect(least(many) / least(few)).toBeLessThan(most);
});

describe('a file that a command removed, by its own record', () => {
  const SWITCH = 'git checkout main';
  const DROPPED = `[main 1a2b3c4] Drop it\n 1 file changed, 9 deletions(-)\n delete mode 100644 ${TOTAL}`;
  const DROP: Step = ['git commit -am "Drop it"', DROPPED];

  it('is gone when its list says so, also in the second record', () => {
    for (const later of [
      'npm run build',
      'npm install',
      'bash scripts/gen.sh',
      'python3 scripts/x.py',
    ])
      inEachWay(
        [PAY, { run: `${REMOVE} && ${later}`, prints: '', removed: [TOTAL] }],
        [`${TOTAL} gone`],
      );
  });

  it('is not made again by a build, whose work are other files', () => {
    for (const later of [
      'npm run build',
      'npx turbo build',
      'make bundle',
      'node scripts/build.mjs',
    ])
      for (const steps of [
        [REMOVE, later],
        [`${REMOVE} && ${later}`],
        [`${REMOVE}; ${later}`, DROP],
      ])
        inEachWay([PAY, ...steps], [`${TOTAL} gone`]);
    for (const file of ['dist/index.js', 'src/gen/client.ts', 'package-lock.json'])
      inEachWay([{ edit: file }, `rm ${file}`, 'npm run build'], [`${file} open`]);
    const drop = [{ edit: 'dist/index.js' }, { drops: 'dist/index.js' }];
    for (const run of ['npm run build', 'npx turbo all', 'make'])
      inEachWay([...drop, run], ['dist/index.js open']);
    inEachWay([...drop, 'npm install'], ['dist/index.js gone']);
  });

  it('is no work of a build because a folder around the project has the name of one', () => {
    const [cwd, provider] = ['/work/build/shop', 'claude-code'] as const;
    const named = { sessionId: `${provider}:back`, provider, providerSessionId: 'back' };
    const state = createInitialState({ ...named, cwd });
    for (const event of eventsOf([PAY, REMOVE, 'npm run build'], 'once'))
      applyEvent(state, JSON.parse(JSON.stringify(event).replaceAll(ROOT, cwd)));
    expect(state.files[`${cwd}/${TOTAL}`]?.gone).toBe(true);
  });

  it('is not made again by the package manager in the same command', () => {
    for (const run of ['npm version patch', 'npm install', 'go get example.com/x'])
      inEachWay([PAY, `${REMOVE} && ${run}`], [`${TOTAL} gone`]);
  });

  it('is gone when the list of the command has it, whatever else the command did', () => {
    const run = `${REMOVE} && cp a.ts "$NEW"`;
    inEachWay([PAY, run], [`${TOTAL} open`]);
    inEachWay([PAY, { run, prints: '', removed: [TOTAL] }], [`${TOTAL} gone`]);
  });

  it('is gone when Git says so behind the step that may have made it', () => {
    const steps = [PAY, REMOVE, 'npm run codegen'];
    inEachWay(steps, [`${TOTAL} open`]);
    for (const proof of [
      DROP,
      ['git status --short', ` D ${TOTAL}\n M src/b.ts`],
      ['cd src/pay && git status --short', ' D total.ts'],
      ['git add -A && git status -s', `D  ${TOTAL}`],
      [
        'git checkout HEAD~1 && npm test; git checkout main',
        `HEAD is now at 1a2b3c4 Say it\nD\t${TOTAL}\n${PASS}Switched to branch 'main'\nD\t${TOTAL}\n`,
      ],
      ['git status', `Changes not staged for commit:\n\tdeleted:    ${TOTAL}\n`],
      [SWITCH, `D\t${TOTAL}\nSwitched to branch 'main'`],
      // Git prints the status behind what it takes out of a stash.
      ['git stash && npm test; git stash pop', `${PASS}\nOn branch main\n\tdeleted:    ${TOTAL}\n`],
    ] satisfies Step[])
      inEachWay([...steps, proof], [`${TOTAL} gone`]);
    for (const other of [
      ['git status --short', ' D src/pay/total.tsx\n D web/src/pay/total.ts'],
      ['cat notes.txt', DROPPED],
      ['git show --summary', DROPPED],
      ['git status --short; npm run codegen', ` D ${TOTAL}`],
      // Only one of the two shows it.
      ['git checkout HEAD~1 && npm test; git checkout main', `D\t${TOTAL}\n${PASS}`],
    ] satisfies Step[])
      inEachWay([...steps, other], [`${TOTAL} open`]);
  });

  it('is not gone when Git does not have it any more and lists it as unknown', () => {
    const steps = [PAY, REMOVE, 'git add -A', 'npm run codegen'];
    const lists = (name: string): Step => ['git status --short', `D  ${TOTAL}\n?? ${name}`];
    inEachWay([...steps, lists(TOTAL)], [`${TOTAL} there`]);
    inEachWay([...steps, lists('src/pay/')], [`${TOTAL} open`]);
    inEachWay([...steps, lists('src/sum.ts')], [`${TOTAL} gone`]);
  });

  it('is gone with a commit only when that was staged behind the last step', () => {
    const print = ` delete mode 100644 ${TOTAL}\n`;
    const staged = [PAY, `git rm -q ${TOTAL}`, 'npm run codegen'];
    for (const run of ['git commit -m x', 'git commit -m x && git add -A'])
      inEachWay([...staged, [run, print]], [`${TOTAL} open`]);
    const early = [PAY, REMOVE, 'git add -A', 'npm run codegen'];
    inEachWay([...early, ['git commit -m x', print]], [`${TOTAL} open`]);
    inEachWay([...early, ['git add -A && git commit -m x', print]], [`${TOTAL} gone`]);
  });

  it('is found by its name when Git puts that in quotes', () => {
    const file = 'src/pay/my total.ts';
    const steps = [{ edit: file }, `rm "${file}"`, 'npm run codegen'];
    inEachWay([...steps, ['git status --short', ` D "${file}"`]], [`${file} gone`]);
  });

  it('is gone again after the merge of the branch that dropped it', () => {
    const [branch, drop] = [
      'git checkout -b drop',
      `${REMOVE} && git add -A && git commit -m "Drop"`,
    ];
    const merged = `Updating 1a2b3c4..5d6e7f8\nFast-forward\n ${TOTAL} | 9 ---------\n 1 file changed, 9 deletions(-)\n delete mode 100644 ${TOTAL}`;
    inEachWay([PAY, branch, drop, SWITCH], [`${TOTAL} open`]);
    inEachWay([PAY, branch, drop, SWITCH, ['git merge drop', merged]], [`${TOTAL} gone`]);
    inEachWay([PAY, branch, drop, [`${SWITCH} && git merge drop`, merged]], [`${TOTAL} gone`]);
  });

  it('stays gone when the step of Git that names a folder took nothing else', () => {
    const FILES = 'Updated 1 path from the index';
    inEachWay([PAY, REMOVE, ['git checkout docs', FILES]], [`${TOTAL} gone`]);
    inEachWay([PAY, REMOVE, ['git checkout src/pay', FILES]], [`${TOTAL} open`]);
    inEachWay([PAY, REMOVE, ['git checkout docs', "Switched to branch 'docs'"]], [`${TOTAL} open`]);
    // The other step can have said it.
    const two = said([PAY, REMOVE, ['git checkout docs; git restore src/b.ts', FILES]]);
    expect(two).toContain(`${TOTAL} open`);
    const none = `Updated 0 paths from the index\n${FILES}`;
    expect(said([PAY, REMOVE, ['git checkout src/b.ts; git checkout .', none]])).toContain(
      `${TOTAL} open`,
    );
    const moved = [{ edit: 'src/old/a.ts' }, 'git mv src/old src/new'];
    inEachWay([...moved, ['git checkout docs', FILES]], ['src/new/a.ts there']);
  });

  it.each<[run: string, prints: string]>([
    ['git pull', 'There is no tracking information for the current branch.\nPlease specify'],
    ['git pull --rebase', 'error: cannot pull with rebase: You have unstaged changes.'],
    ['git pull', 'ssh: Could not resolve hostname example.com\nfatal: Could not read from remote'],
    ['git pull', "fatal: unable to access 'https://example.com/a.git/': Could not resolve host"],
    ['git rebase main', 'error: cannot rebase: You have unstaged changes.\nerror: Please commit'],
    ['git merge next', 'merge: next - not something we can merge'],
    [
      'git merge next',
      'error: Your local changes to the following files would be overwritten by merge:\n\tsrc/b.ts\nAborting',
    ],
    [
      'git revert HEAD',
      'error: your local changes would be overwritten by revert.\nfatal: revert failed',
    ],
    ['git cherry-pick 1a2b3c4', 'error: your local changes would be overwritten by cherry-pick.'],
    ['git apply old.patch', "error: can't open patch 'old.patch': No such file or directory"],
  ])('stays gone when Git refused to begin: %s, %s', (run, prints) => {
    inEachWay([PAY, REMOVE, [run, prints, 1]], [`${TOTAL} gone`]);
  });

  it('may be there again when Git began and came to a conflict', () => {
    const conflict = 'CONFLICT (content): Merge conflict in src/b.ts\nAutomatic merge failed';
    for (const run of ['git merge next', 'git pull', 'git cherry-pick 1a2b3c4'])
      inEachWay([PAY, REMOVE, [run, conflict, 1]], [`${TOTAL} open`]);
  });

  it('does not come out of a stash that was made of another folder', () => {
    const aside = 'git stash push -m wip -- src/old';
    inEachWay([PAY, aside, REMOVE, 'git stash pop'], [`${TOTAL} gone`]);
    inEachWay([PAY, 'git stash push -- src/pay', REMOVE, 'git stash pop'], [`${TOTAL} open`]);
  });

  it('was committed with a message of any length', () => {
    const long = `git add -A && git commit -m "$(cat <<'EOF'\n${'All of it.\n'.repeat(150)}EOF\n)"`;
    for (const later of ['git stash', 'git checkout .'])
      inEachWay(
        [PAY, REMOVE, long, { edit: 'src/b.ts' }, later],
        ['src/b.ts there', `${TOTAL} gone`],
      );
  });
});

describe('a file that Git never had', () => {
  const MOVES = [
    'git checkout main',
    'git switch main',
    'git stash',
    'git checkout .',
    'git reset --hard',
    'git revert HEAD',
  ];

  it('does not come back when it was made here and in no commit', () => {
    const own = [PAY, { makes: 'try.mjs' }];
    for (const commit of [
      'git add src && git commit -m x',
      'git commit -am x',
      'git add -u; git commit -m x',
    ])
      for (const later of MOVES)
        inEachWay([...own, commit, 'rm try.mjs', later], [`${TOTAL} there`]);
    // Of a quiet commit only the look at the repository tells the name.
    const [first, second] = [{ head: 'a'.repeat(40) }, { head: 'b'.repeat(40) }];
    inEachWay(
      [first, ...own, 'git commit -qam x', second, 'rm try.mjs', 'git checkout main'],
      [`${TOTAL} there`],
    );
    for (const commit of [
      COMMIT,
      'git add try.mjs && git commit -m x',
      'git add . ; git commit -am x',
    ])
      inEachWay(
        [...own, commit, 'rm try.mjs', 'git checkout main'],
        [`${TOTAL} there`, 'try.mjs open'],
      );
  });

  it('does not come back when a command wrote it only to give it another name', () => {
    for (const run of [
      'jq .version=2 package.json > tmp.json && mv tmp.json package.json',
      'sed s/a/b/ package.json > package.json.tmp && mv package.json.tmp package.json',
    ])
      for (const later of MOVES)
        inEachWay([PAY, run, later], ['package.json perhaps', `${TOTAL} there`]);
  });
});

describe('a file that was moved and not committed', () => {
  const NEW = 'src/sum.ts';

  it('is not under its old name when Git says so', () => {
    for (const run of ['git switch main', 'git checkout main'])
      for (const move of [MOVE, `git ${MOVE}`])
        inEachWay([PAY, move, [run, `D\t${TOTAL}\nSwitched to branch 'main'`]], [`${NEW} there`]);
  });

  it('is not under it any more when a later command shows that', () => {
    const steps = [`echo x > ${TOTAL}`, MOVE, ['npm test', PASS], 'git checkout .'] as Step[];
    const shows: Step = ['git status --short', ` D ${TOTAL}\n?? src/sum.ts`];
    inEachWay([PAY, ...steps], [`${TOTAL} perhaps`, 'src/sum.ts there']);
    inEachWay([PAY, ...steps, shows], ['src/sum.ts there']);
    // The check is no older than what was written then.
    const isStale = (...steps: Step[]) => stateOf(steps, 'once').verifications.at(-1)?.stale;
    expect([isStale(...steps), isStale(...steps, shows)]).toEqual([true, false]);
  });

  it('swaps its name with another one by way of a third', () => {
    const [A, B] = ['src/tax.ts', 'src/price.ts'];
    for (const mv of ['mv', 'git mv'])
      for (const third of ['tmp', 'src/t']) {
        const steps = [`${mv} ${A} ${third}`, `${mv} ${B} ${A}`, `${mv} ${third} ${B}`];
        const both = [{ edit: A }, { edit: B }];
        for (const run of [[steps.join(' && ')], steps])
          inEachWay([...both, ...run], [`${B} there`, `${A} there`]);
      }
  });

  it('is there again when its folder came back from the one for temporary files', () => {
    const PASSED: Step = ['npm test', PASS];
    for (const [away, back] of [
      ['mv src/pay /tmp/pay', 'mv /tmp/pay src/pay'],
      ['mv src/pay /tmp/', 'mv /tmp/pay src/'],
      [`mv ${TOTAL} /tmp/`, `mv /tmp/total.ts ${TOTAL}`],
    ] as const) {
      inEachWay([PAY, away, PASSED], [`${TOTAL} open`]);
      inEachWay([PAY, away, PASSED, back], [`${TOTAL} there`]);
      inEachWay([PAY, `${away} && ${back}`], [`${TOTAL} there`]);
      inEachWay([PAY, away, `${back} 2>/dev/null; ls`], [`${TOTAL} open`]);
    }
  });

  it('is told in the same way however often a step is recorded', () => {
    inEachWay([PAY, `git ${MOVE}`, `mv ${NEW} ${TOTAL}; git stash`], [`${TOTAL} open`]);
    const [away, back] = ['git mv src/pay src/bill', 'mv src/bill src/pay; git stash -u'];
    inEachWay([PAY, away, back], [`${TOTAL} open`]);
    const log = (way: (typeof WAYS)[number]) => {
      const state = stateOf([], way);
      return eventsOf([PAY, MOVE, 'git stash'], way)
        .flatMap((event) => applyEvent(state, event).map(({ summary }) => summary))
        .filter((line) => line.startsWith('May have changed'));
    };
    expect(WAYS.map(log)).toEqual(WAYS.map(() => ['May have changed total.ts with a command']));
  });
});

describe('a step of Git in another project', () => {
  const [OTHER, UNKNOWN] = ['cd /work/other', 'cd "$PROJECT"'];
  const STAGED = `git ${REMOVE}`;
  const COMMITTED: Step = [`${STAGED} && git commit -m x`, '[main 1a2b3c4] x'];

  it('commits and stages nothing here', () => {
    for (const where of [OTHER, UNKNOWN])
      for (const run of ['git commit -am y', 'git add -A && git commit -m y']) {
        const there: Step = [`${where} && ${run}`, '[main 5d6e7f8] y'];
        inEachWay([PAY, REMOVE, there, 'git checkout .'], [`${TOTAL} open`]);
        const back = ['git switch next', 'git switch main'];
        inEachWay([PAY, REMOVE, there, ...back], [`${TOTAL} open`]);
      }
    const prints = '[main 5d6e7f8] y';
    for (const there of [
      ['git -C /work/other commit -am y', prints],
      { run: 'git commit -am y', prints, from: '/work/other' },
    ] as Step[])
      inEachWay([PAY, REMOVE, there, 'git checkout .'], [`${TOTAL} open`]);
    // Below the root it is the same project.
    for (const where of ['cd src', `cd ${ROOT}/src/pay`])
      inEachWay([PAY, REMOVE, `${where} && git commit -am y`, 'git checkout .'], [`${TOTAL} gone`]);
  });

  it('takes nothing back that was staged or committed here', () => {
    for (const [went, run] of [
      [STAGED, 'git reset -q'],
      [COMMITTED, 'git reset -q HEAD~1'],
    ] as const) {
      inEachWay([PAY, went, `${OTHER} && ${run}`, 'git checkout .'], [`${TOTAL} gone`]);
      // It can have been this one, or the one around it.
      for (const where of [UNKNOWN, 'cd /work'])
        inEachWay([PAY, went, `${where} && ${run}`, 'git checkout .'], [`${TOTAL} open`]);
    }
  });

  it('has its own branches', () => {
    const there: Step = [`${OTHER} && git commit -am y`, '[main 5d6e7f8] y'];
    inEachWay([PAY, COMMITTED, 'git checkout old', there, 'git checkout main'], [`${TOTAL} gone`]);
  });
});

describe('what the steps of a command print', () => {
  const GONE = `D\t${TOTAL}\n`;
  const DROPPED = ` delete mode 100644 ${TOTAL}\n`;
  const DROP = `${REMOVE} && git commit -qam x`;
  const NO_REMOTE = 'There is no tracking information for the current branch.\nPlease specify';

  it.each<Step[]>([
    [REMOVE, ['git diff --name-status && git checkout .', `${GONE}Updated 1 path from the index`]],
    [REMOVE, ['git diff --name-status HEAD; git reset --hard', `${GONE}HEAD is now at 1a2b3c4 x`]],
    [REMOVE, ['git stash; git stash show --name-status; git checkout main', GONE]],
    [
      DROP,
      ['git log --name-status -1 && git reset --hard HEAD~1', `${GONE}HEAD is now at 1a2b3c4`],
    ],
    [
      DROP,
      ['git show --summary && git revert --no-edit HEAD', `${DROPPED}[main 1a2b3c4] Revert "x"`],
    ],
    [REMOVE, 'npm run codegen', [`${COMMIT}; git -C ../lib commit -am y`, DROPPED]],
  ])('is no proof when it can be a list of what was, or of another project: %#', (...steps) => {
    inEachWay([PAY, ...steps], [`${TOTAL} open`]);
  });

  it.each<Step[]>([
    [DROP, ['git reset --hard HEAD~1 && git pull', NO_REMOTE, 1]],
    [DROP, ['git reset --hard HEAD~1; git pull', NO_REMOTE, 1]],
    [DROP, ['git pull; git reset --hard HEAD~1', NO_REMOTE]],
    [DROP, ['git checkout next && git pull', `Switched to branch 'next'\n${NO_REMOTE}`, 1]],
    [DROP, ['git revert --no-edit HEAD; git pull', `[main 1a2b3c4] Revert "x"\n${NO_REMOTE}`, 1]],
    [REMOVE, ['bash scripts/restore.sh; git pull', NO_REMOTE, 1]],
    [REMOVE, ['bash scripts/restore.sh; npm run lint', 'npm error Missing script: "lint"', 1]],
    [
      REMOVE,
      ['bash scripts/restore.sh; npx x', 'npm error could not determine executable to run', 1],
    ],
    // Two can say so, and one of them may have worked.
    [
      REMOVE,
      [
        'git merge next; git pull',
        'error: Your local changes to the following files would be overwritten by merge:\n\tsrc/b.ts',
        1,
      ],
    ],
    // They had begun.
    [REMOVE, ['git pull && pnpm install', 'Updating 1a2b3c4..5d6e7f8\nAlready up to date', 0]],
    [
      REMOVE,
      [
        'git cherry-pick 1a2b3c4 5d6e7f8',
        '[main 9a9b9c9] One\nerror: your local changes would be overwritten by cherry-pick.',
        1,
      ],
    ],
  ])('says of no other step that it did nothing: %#', (...steps) => {
    inEachWay([PAY, ...steps], [`${TOTAL} open`]);
  });

  it.each<[run: string, prints: string]>([
    ['git commit -am x; git pull', `[main 1a2b3c4] x\n${NO_REMOTE}`],
    ['git pull', 'fatal: Need to specify how to reconcile divergent branches.'],
    ['tar xzf old.tgz', "tar: Error opening archive: Failed to open 'old.tgz'"],
    ['tar xzf old.tgz && ls', 'tar: old.tgz: Cannot open: No such file or directory'],
    ['unzip old.zip; ls', 'unzip:  cannot find or open old.zip, old.zip.zip or old.zip.ZIP.'],
    ['make codegen', "make: *** No rule to make target `codegen'.  Stop."],
    ['npx tsx scripts/seed.ts', 'npm error could not determine executable to run'],
    ['python3 seed.py', "/usr/bin/python3: can't open file '/work/shop/seed.py': [Errno 2] No"],
    [
      'node scripts/prepare.mjs',
      "Error: Cannot find module '/work/shop/scripts/prepare.mjs'\n  code: 'MODULE_NOT_FOUND',\n  requireStack: []\n}",
    ],
  ])('says that a step never began: %s', (run, prints) => {
    inEachWay([PAY, REMOVE, [run, prints, 1]], [`${TOTAL} gone`]);
  });

  it('is the status only behind what came out of a stash', () => {
    const run = 'git stash && git checkout next && npm test; git checkout main && git stash pop';
    const prints = `Switched to branch 'next'\n${PASS}On branch main\n\tdeleted:    ${TOTAL}\n`;
    inEachWay([PAY, REMOVE, [run, prints]], [`${TOTAL} gone`]);
  });
});

describe('a file that a later step shows where it was', () => {
  const FAILED: Step = [
    `mv ${TOTAL} src/bill/total.ts`,
    `mv: rename ${TOTAL} to src/bill/total.ts: No such file or directory`,
    1,
  ];
  const SHOWS: Step[] = [
    ['git status --short', ` M ${TOTAL}`],
    ['git status --porcelain', `A  ${TOTAL}`],
    ['git status', `Changes not staged for commit:\n\tmodified:   ${TOTAL}\n`],
    ['git status', `Untracked files:\n\t${TOTAL}\n`],
    ['git switch next', `M\t${TOTAL}\nSwitched to branch 'next'`],
    `cat ${TOTAL}`,
    `cd src && head -n 20 pay/total.ts | grep x`,
    `sed -n '1,20p' ${TOTAL}`,
    ['ls src/pay', 'tax.ts\ntotal.ts'],
    ['ls -la src/pay/ | head', 'total 8\n-rw-r--r--  1 dev  staff  42 Dec 21 09:00 total.ts'],
  ];

  it.each(SHOWS)('is there, whatever came before it: %s', (shows) => {
    for (const doubt of [FAILED, `${REMOVE} 2>/dev/null; ls docs`])
      inEachWay([PAY, doubt, shows], [`${TOTAL} there`]);
    for (const later of ['npm run codegen', 'bash scripts/lint.sh'])
      inEachWay([PAY, REMOVE, later, shows], [`${TOTAL} there`]);
  });

  it('is there behind a removal in the same command, and not before it', () => {
    const quiet = `${REMOVE} 2>/dev/null`;
    inEachWay([PAY, [`${quiet}; ls src/pay`, 'total.ts']], [`${TOTAL} there`]);
    inEachWay([PAY, [`ls src/pay; ${quiet}; true`, 'total.ts']], [`${TOTAL} open`]);
    inEachWay([PAY, `cat ${TOTAL} && ${REMOVE}`], [`${TOTAL} gone`]);
  });

  it.each<Step>([
    [`cat ${TOTAL}`, `cat: ${TOTAL}: No such file or directory`, 1],
    `cat ${TOTAL} 2>/dev/null; ls docs`,
    ['ls src/pay', 'tax.ts'],
    ['ls src/bill', 'total.ts'],
    // Another step may have printed the name.
    ['ls src/pay; cat list.txt', 'total.ts'],
    ['git status --short', `?? src/pay/`],
    ['git diff --name-status', `M\t${TOTAL}`],
    ['cd ../lib && git status --short', ` M ${TOTAL}`],
    ['bash -c "cat src/pay/total.ts; ls"', 'src'],
  ])('is not shown by this: %s', (shows) => {
    inEachWay([PAY, FAILED, shows], [`${TOTAL} open`]);
    inEachWay([PAY, REMOVE, shows], [`${TOTAL} gone`]);
  });
});

describe('a file that went from a branch, when Git goes there again', () => {
  const drop = (branch: string): Step => [
    `${REMOVE} && git commit -am "Drop"`,
    `[${branch} 1a2b3c4] Drop\n 1 file changed, 4 deletions(-)`,
  ];
  const DROPS = [PAY, drop('main'), 'npm test'];

  it('is there again each time that Git is on the other branch', () => {
    const [NEXT, BACK] = ['git checkout next', 'git checkout main'];
    inEachWay([...DROPS, NEXT, BACK, NEXT], [`${TOTAL} open`]);
    inEachWay([...DROPS, NEXT, BACK, NEXT, BACK], [`${TOTAL} gone`]);
    inEachWay([...DROPS, 'git switch next', 'git switch -', NEXT], [`${TOTAL} open`]);
    // Git was on `main` when the session began, and a quiet commit does not name it.
    const quiet = [{ head: 'a'.repeat(40), on: 'main' }, PAY, `git ${REMOVE} && git commit -qm x`];
    inEachWay([...quiet, NEXT, BACK, NEXT], [`${TOTAL} open`]);
    inEachWay([...quiet, NEXT, BACK, NEXT, BACK], [`${TOTAL} gone`]);
    const moved: Step = [`git ${MOVE} && git commit -m x`, '[main 1a2b3c4] x'];
    const open = [`${TOTAL} perhaps`, 'src/sum.ts open'];
    inEachWay([PAY, moved, NEXT, BACK, NEXT], open);
    inEachWay([PAY, moved, NEXT, BACK, NEXT, BACK], ['src/sum.ts there']);
  });

  it('is gone on a branch that began without it, and not on one from elsewhere', () => {
    const on = (begins: string) => [...DROPS, begins, 'git checkout main', 'git checkout feature'];
    for (const begins of ['git checkout -b feature', 'git switch -c feature'])
      inEachWay(on(begins), [`${TOTAL} gone`]);
    for (const begins of ['git checkout -b feature old', 'git switch -c feature old'])
      inEachWay(on(begins), [`${TOTAL} open`]);
    // What is made on it afterwards is on it, wherever it began.
    const begins = 'git checkout -b feature old';
    const work = [PAY, begins, drop('feature'), 'git checkout main', 'git checkout feature'];
    inEachWay(work, [`${TOTAL} gone`]);
  });

  it('can be back on a branch that was put to another commit', () => {
    for (const run of ['git branch -f main old', 'git fetch origin main:main']) {
      const steps = [...DROPS, 'git checkout next', run, 'git checkout main'];
      inEachWay(steps, [`${TOTAL} open`]);
      inEachWay([...steps, 'git checkout next', 'git checkout main'], [`${TOTAL} open`]);
    }
  });

  it('may be on the other branch, and is gone on its own', () => {
    inEachWay([...DROPS, 'git checkout other'], [`${TOTAL} open`]);
    for (const back of [
      ['git checkout other && npm test', 'git checkout main'],
      ['git switch other', 'npm test', 'git switch main', 'git status'],
      ['git checkout other', 'git checkout -'],
      ['git checkout other', 'git switch third', 'git switch main'],
      ['git switch other', 'git switch main', 'git checkout -b next other', 'git checkout main'],
      ['git switch other', 'git switch -', 'git switch other', 'git switch -'],
      ['git checkout HEAD~1', 'npm test', 'git checkout main'],
      ['git checkout other && npm test; git checkout main'],
      ['git checkout -q other && npm test && git checkout -q -'],
      ['git checkout -b next; git checkout other', 'git checkout main'],
      ['git checkout -b next; git checkout main'],
    ])
      inEachWay([...DROPS, ...back], [`${TOTAL} gone`]);
    const whole = `${REMOVE} && git commit -am "Drop" && git checkout other && npm test && git checkout main`;
    const printed = `[main 1a2b3c4] Drop\n${PASS}`;
    inEachWay([PAY, [whole, printed]], [`${TOTAL} gone`]);
  });

  it('is gone on a branch that began with it', () => {
    const next = ['git checkout -b next', `${REMOVE} && git commit -qam "Drop"`];
    inEachWay([PAY, ...next, 'git checkout main'], [`${TOTAL} open`]);
    inEachWay([PAY, ...next, 'git checkout main', 'git checkout next'], [`${TOTAL} gone`]);
    const again = ['git checkout main', 'git checkout -B next main'];
    inEachWay([PAY, ...next, ...again], [`${TOTAL} open`]);
  });

  it('is gone on the branch on which the session began', () => {
    const away = [PAY, `${REMOVE} && git commit -qam x`, 'git checkout other'];
    const [on, back] = ['1a2b3c4', 'git checkout main'];
    inEachWay([{ head: on, on: 'main' }, ...away, back], [`${TOTAL} gone`]);
    inEachWay([{ head: on, on: 'next' }, ...away, back], [`${TOTAL} open`]);
  });

  it('is on the branch before when Git was told to stay', () => {
    const stays: Step = ['git checkout other', "Already on 'other'"];
    inEachWay([...DROPS, 'git checkout other', stays, 'git checkout -'], [`${TOTAL} open`]);
    inEachWay([...DROPS, 'git checkout other', stays, 'git checkout main'], [`${TOTAL} gone`]);
  });

  it('may be there when nobody knows that it is that branch or that commit', () => {
    for (const steps of [
      // The first branch has no name here.
      [PAY, `${REMOVE} && git commit -qam x`, 'git checkout other', 'git checkout main'],
      [PAY, drop('next'), 'git checkout other', 'git checkout main'],
      [PAY, REMOVE, 'git checkout other', 'git checkout -'],
      [...DROPS, 'git checkout other', ['git checkout main', 'error: no', 1]],
      [...DROPS, 'git checkout other', '[ -d web ] && git checkout main; ls'],
      [...DROPS, 'git checkout other', 'cd ../shop-two && git checkout main'],
      [...DROPS, 'git checkout other', 'git branch -f main other', 'git checkout main'],
      [...DROPS, 'git checkout other', 'git fetch origin main:main', 'git checkout main'],
      [...DROPS, 'git checkout other', 'git checkout -b main', 'git checkout main'],
      [...DROPS, 'gh pr checkout 3', 'git checkout main'],
      [...DROPS, 'git pull', 'git checkout other', 'git checkout main'],
      [...DROPS, 'git checkout -b next', 'npm run codegen', 'git checkout main'],
      [PAY, drop('1.x'), 'git checkout other', 'git checkout 1.x'],
      // It took a folder of that name, and Git was on the same branch all the time.
      [
        ...[...DROPS, ['git checkout docs', 'Updated 2 paths from the index'] satisfies Step],
        ...['git revert --no-edit HEAD', 'git checkout main'],
      ],
    ] satisfies Step[][])
      expect(said(steps)).toEqual([`${TOTAL} open`]);
  });

  it('is under its new name alone', () => {
    const moved: Step[] = [PAY, `git ${MOVE}`, ['git commit -m "Move"', '[main 1a2b3c4] Move']];
    inEachWay([...moved, 'git checkout other'], [`${TOTAL} perhaps`, 'src/sum.ts open']);
    inEachWay([...moved, 'git checkout other', 'git checkout main'], ['src/sum.ts there']);
    inEachWay([...moved, 'git checkout other; git checkout main'], ['src/sum.ts there']);
  });
});

it('is still gone behind a step of the same command that is known not to have it', () => {
  const commit = `${REMOVE} && git commit -qam "Drop"`;
  for (const run of [`${commit} && git stash`, `${REMOVE} && git checkout -- docs`])
    inEachWay([PAY, run], [`${TOTAL} gone`]);
  for (const run of [`${REMOVE} && git stash`, `${commit} && git pull`, `${REMOVE}; ./x.sh`])
    inEachWay([PAY, run], [`${TOTAL} open`]);
});

describe('what is noted of a file that went', () => {
  it('stays however many files went, and however much comes later', () => {
    const files = Array.from({ length: 1100 }, (_, n) => `src/old/f${n}.ts`);
    const all = [...files.map((edit) => ({ edit })), 'rm -rf src/old', 'git checkout -- .'];
    expect(new Set(said(all).map((file) => file.split(' ')[1]))).toEqual(new Set(['open']));
  });

  it('stays for a file whose folder was moved, whatever may have written since', () => {
    const later = Array.from({ length: 60 }, () => 'npx prettier --write .');
    const state = stateOf([PAY, 'mv src/pay/ web/', ...later], 'once');
    const [file] = Object.values(state.files);
    expect(file && wentWithFolder(state, file)).toBeDefined();
  });
});

describe('a folder that was removed with all that is in it', () => {
  const [TAX, WHOLE] = ['src/pay/tax.ts', 'rm -rf src/pay'];

  it('takes the files of the session along', () => {
    for (const run of [WHOLE, 'rm -r src/pay/', 'rm -rf dist src', 'cd src && rm -rf pay'])
      inEachWay([PAY, { edit: 'a.md' }, { makes: TAX }, run], ['a.md there', `${TOTAL} gone`]);
    inEachWay([PAY, 'git rm -rq src/pay'], [`${TOTAL} gone`]);
  });

  it('leaves a file behind that Git does not know', () => {
    const [whole, there] = ['git rm -rfq src/pay', `${TAX} there`];
    inEachWay([PAY, { makes: TAX }, whole], [there, `${TOTAL} gone`]);
    inEachWay([PAY, { makes: TAX }, 'git add -A', whole], [`${TOTAL} gone`]);
    // Somebody may have committed it.
    const head: Step[] = [{ head: 'a1' }, { makes: TAX }, { head: 'b2' }];
    inEachWay([PAY, ...head, whole], [`${TAX} open`, `${TOTAL} gone`]);
  });

  it('is there again when one of the steps that write it passed', () => {
    const missing = 'cp: a.ts: No such file or directory';
    const both = `cp b.ts ${TOTAL} && cp a.ts ${TOTAL}`;
    inEachWay([PAY, `rm ${TOTAL}`, [both, missing, 1]], [`${TOTAL} there`]);
    inEachWay([PAY, `rm ${TOTAL}`, [both, missing.replace('a', 'b'), 1]], [`${TOTAL} gone`]);
    const makes = `test -f b.ts && ${both.replace('&&', ';')}`;
    inEachWay([PAY, `rm ${TOTAL}`, [makes, missing, 1]], [`${TOTAL} open`]);
    // It may have been either of them.
    const restore = `git checkout -- ${TOTAL}; git checkout HEAD~1 -- ${TOTAL}`;
    const either: Step = [`${restore}; ls`, 'fatal: invalid reference: HEAD~1'];
    inEachWay([PAY, `rm ${TOTAL}`, either], [`${TOTAL} there`]);
  });

  it('is left as it was when Git took nothing of it', () => {
    const refused = `error: the following file has local modifications:\n    ${TOTAL}`;
    inEachWay([PAY, ['git rm -r src/pay', refused, 1]], [`${TOTAL} there`]);
    inEachWay([PAY, ['git rm -r src/pay; git status', refused]], [`${TOTAL} there`]);
  });

  it('may have taken them, or not, like any other removal', () => {
    for (const run of [`${WHOLE} 2>/dev/null; ls docs`, 'rm -rf src/pay/*', 'rm -rf src/*'])
      inEachWay([PAY, run], [`${TOTAL} open`]);
    for (const run of ['rm -rf src/pa', 'rm -rf src/tax', '[ -d web ] || rm -rf src/pay'])
      expect(said([PAY, run])).not.toContain(`${TOTAL} gone`);
    inEachWay([PAY, 'rm -rf src/tax'], [`${TOTAL} there`]);
    inEachWay([PAY, `cp -R src/pay ../aside && ${WHOLE} && git checkout .`], [`${TOTAL} open`]);
    inEachWay([PAY, `${WHOLE} && mkdir src/pay && cp ../a.ts ${TOTAL}`], [`${TOTAL} there`]);
  });
});
