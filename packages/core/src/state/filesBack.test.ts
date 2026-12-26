import type { StoredEvent, ToolResult } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { createInitialState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';
import type { RunState } from './runState.ts';

const ROOT = '/work/shop';
const PASS = ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n';

/** A command, with what it prints and its exit code, or a file that the edit tool changes or makes. */
type Step =
  | string
  | [run: string, prints: string, exit?: number]
  | { edit: string }
  | { makes: string }
  /** Another call goes on while these run. */
  | { run: string; during: Step[] }
  /** Somebody has committed in the project. */
  | { head: string };

/**
 * `twice`: a hook tells each result before the transcript does. `early`: a hook of Codex tells it
 * without an exit code. `read back`: the state is stored and read again after each event.
 */
const WAYS = ['once', 'twice', 'early', 'read back'] as const;

function eventsOf(steps: readonly Step[], way: (typeof WAYS)[number]): StoredEvent[] {
  const program = way === 'early' ? 'codex' : 'claude-code';
  const b = new EventBuilder(`${program}:back`);
  const ended = (id: string, prints: string, exit: number): StoredEvent[] => {
    const printed = { outputExcerpt: prints, outputChars: prints.length, truncated: false };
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
    const done = b.toolCompleted(id, 'Bash', result('inferred-success'));
    return way === 'twice' ? [hooked(done), done] : [done];
  };
  const tellSteps = (steps: readonly Step[], outer: string): StoredEvent[] =>
    steps.flatMap((step, nth) => {
      const id = `${outer}${nth}`;
      if (typeof step === 'object' && 'head' in step) {
        const git = { kind: 'git.snapshot', repoRoot: ROOT, head: step.head } as const;
        return [{ ...b.turnStarted(''), id: `git:${id}`, ...git } as StoredEvent];
      }
      if (typeof step === 'object' && 'during' in step) {
        const called = b.toolCalled(id, 'Bash', { kind: 'command', command: step.run });
        return [called, ...tellSteps(step.during, `${id}-`), ...ended(id, '', 0)];
      }
      if (typeof step === 'object' && 'edit' in step)
        return b.edit(id, `${ROOT}/${step.edit}`, 3, 1);
      if (typeof step === 'object' && 'makes' in step) {
        const lines = { linesAdded: 3, linesRemoved: 0, applied: true };
        const changes = [{ path: `${ROOT}/${step.makes}`, change: 'add', ...lines } as const];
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
    if (way === 'read back') state = JSON.parse(JSON.stringify(state));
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
      return `${path.slice(ROOT.length + 1)} ${fate}`;
    })
    .sort();
}

/** What is said of these steps, however their records come. */
const inEachWay = (steps: readonly Step[], expected: string[]) =>
  expect(Object.fromEntries(WAYS.map((way) => [way, said(steps, way)]))).toEqual(
    Object.fromEntries(WAYS.map((way) => [way, expected])),
  );

const TOTAL = 'src/pay/total.ts';
const PAY = { edit: TOTAL };
const REMOVE = `rm ${TOTAL}`;
const MOVE = `mv ${TOTAL} src/sum.ts`;
const COMMIT = 'git add -A && git commit -qm x';

describe('a file that went, after a later command', () => {
  it.each<Step>([
    // A program can write what is missing.
    'npm run build',
    'npx turbo build',
    'node scripts/build.mjs',
    './scripts/generate.sh',
    // What is in the folder or in the archive has names that nobody knows.
    'cp -r ../backup/pay src/',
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
    'npm install',
    'npm install zod',
    'cargo build',
    'go get example.com/x',
    'rm -rf dist',
    'npm run clean',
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
    // They say that they found nothing to do.
    ['git checkout .', 'Updated 0 paths from the index'],
    ['git stash', 'No local changes to save'],
    ['git stash pop', 'No stash entries found.', 1],
    ['git pull', 'Already up to date.'],
    ['git checkout main', "Already on 'main'"],
    ['git merge --abort', 'fatal: There is no merge to abort (MERGE_HEAD missing).', 128],
    ['npm run codegen', 'npm error Missing script: "codegen"', 1],
    // They did not run.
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
    const run = `python3 - <<'E'\nopen('${TOTAL}', 'w').write('x')\nraise SystemExit(1)\nE`;
    inEachWay([PAY, REMOVE, [run, '', 1]], [`${TOTAL} open`]);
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
      ['npx vitest run'],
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

  it('is not made by a build when a command had written all of it', () => {
    const scratch = "cat > try.mjs <<'E'\nimport './src/pay/total.ts'\nE\nnode try.mjs";
    inEachWay([PAY, scratch, 'rm try.mjs', 'npm run build'], [`${TOTAL} there`, 'try.mjs gone']);
    const own = "cat > src/gen/a.ts <<'E'\nx\nE";
    inEachWay(
      [PAY, own, 'rm src/gen/a.ts', 'npm run build'],
      ['src/gen/a.ts open', `${TOTAL} there`],
    );
  });
});

it('is not asked about any more when another file took its name', () => {
  inEachWay(
    [PAY, { edit: 'src/a.ts' }, REMOVE, `mv src/a.ts ${TOTAL}`, 'npm run build'],
    [`${TOTAL} there`],
  );
});

describe('the check that a file that may be there again had', () => {
  const doubtOf = (run: string, went = REMOVE) => {
    const state = stateOf([PAY, went, [run, PASS]], 'once');
    const { files } = projectSession(state, Date.parse(state.lastEventAt ?? '') + 1000).changes;
    return files.find(({ inferred }) => !inferred)?.mayHaveChanged;
  };

  it('is from before the last step that may have done it', () => {
    expect(doubtOf('npm run build; npm test')).toBe(
      'A command may have moved or removed total.ts.',
    );
    const abort = 'git merge --abort';
    for (const run of [`npm test; ${abort}`, `npm run build; npm test; ${abort}`])
      expect(doubtOf(run)).toMatch(/after this check/);
    expect(doubtOf(`git checkout .; npm test; ${abort}`, MOVE)).toMatch(/after this check/);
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
    // One stash is left.
    inEachWay([PAY, REMOVE, 'git stash', 'git stash', POP], [`${TOTAL} open`]);
    inEachWay([PAY, REMOVE, 'git stash', 'git stash drop', POP], [`${TOTAL} open`]);
    inEachWay([PAY, REMOVE, 'git stash', `${POP} 2>/dev/null; ls`], [`${TOTAL} open`]);
    // The second one took nothing.
    const NONE = 'No local changes to save';
    inEachWay([PAY, REMOVE, 'git stash', ['git stash; ls', NONE], POP], [`${TOTAL} gone`]);
  });

  it('may come out of the stash when it went after that', () => {
    const POP = 'git stash pop';
    inEachWay([PAY, 'git stash', REMOVE, POP], [`${TOTAL} open`]);
    inEachWay([PAY, 'git stash', MOVE, POP], [`${TOTAL} perhaps`, 'src/sum.ts there']);
    inEachWay([PAY, 'git stash', POP, REMOVE], [`${TOTAL} gone`]);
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
    for (const later of ['git restore .', 'git checkout .', 'git reset --hard', 'npm run build'])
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
    const failed: Step = ['npm test && mkdir -p src/bill && git restore docs', '', 1];
    inEachWay(
      [PAY, { edit: 'docs/a.md' }, 'rm docs/a.md', failed, FOLDER],
      ['docs/a.md gone', 'src/bill/total.ts there'],
    );
    inEachWay([PAY, 'mkdir -p src/bill', 'rmdir src/bill', FOLDER], ['src/bill/total.ts there']);
    inEachWay([PAY, 'mkdir -p src/bill', 'rm -rf src/bill', FOLDER], ['src/bill/total.ts there']);
    // That a folder in it was to go does not say that it was there.
    inEachWay([PAY, 'rm -rf src/bill/old', FOLDER], ['src/bill/total.ts there']);
    const other = 'mv src/c/a.ts src/b.ts';
    inEachWay([PAY, other, FOLDER], ['src/b.ts perhaps', 'src/bill/total.ts there']);
  });

  it('may be there when a file lay in it', () => {
    for (const went of ['rm src/bill/tax.ts', 'git rm -q src/bill/tax.ts'])
      expect(said([PAY, { edit: 'src/bill/tax.ts' }, went, FOLDER])).toEqual([
        // The folder that came can hold one of that name.
        'src/bill/tax.ts open',
        `${TOTAL} there`,
      ]);
  });
});

it('says the same of a state that was stored and read again', () => {
  const steps = ['src/b.ts', 'src/a.ts', 'src/c.ts'].map((edit) => ({ edit }));
  const removed = ['rm src/c.ts', 'rm src/b.ts', 'mv src/a.ts src/d.ts', 'git checkout .'];
  const [once, read] = (['once', 'read back'] as const).map((way) =>
    stateOf([...steps, ...removed], way),
  );
  expect(JSON.parse(JSON.stringify(once))).toEqual(read);
});

describe('a doubt about a file', () => {
  it('goes along when its folder moves', () => {
    const steps = [PAY, { edit: 'src/pay/tax.ts' }, 'rm src/pay/tax.ts', 'npm run build'];
    inEachWay(
      [...steps, 'mv src/pay src/bill'],
      ['src/bill/tax.ts open', 'src/bill/total.ts there'],
    );
  });

  it('ends when it is surely there, or surely gone', () => {
    inEachWay([PAY, REMOVE, 'git reset --hard', MOVE], ['src/sum.ts there']);
    inEachWay([PAY, REMOVE, `git reset --hard; ${MOVE}`], ['src/sum.ts there']);
    const steps = [PAY, REMOVE, 'npm run build'];
    inEachWay([...steps, `cp ../a.ts ${TOTAL}`], [`${TOTAL} there`]);
    inEachWay([...steps, `rm -f ${TOTAL}`], [`${TOTAL} gone`]);
  });
});

it('asks each file that went once for each kind of step, however long the session is', () => {
  const spent = (count: number) => {
    const steps = Array.from({ length: count }, (_, nth): Step[] => [
      { makes: `t${nth}.mjs` },
      `rm t${nth}.mjs`,
      'git stash',
    ]);
    const events = eventsOf(steps.flat(), 'once');
    const start = { sessionId: 'claude-code:back', provider: 'claude-code' as const };
    const state = createInitialState({ ...start, providerSessionId: 'back', cwd: ROOT });
    const before = process.cpuUsage();
    for (const event of events) applyEvent(state, event);
    const { user, system } = process.cpuUsage(before);
    return user + system;
  };
  const least = (count: number) => Math.min(spent(count), spent(count), spent(count));
  // Eight times the files would cost 64 times as much if each command asked all of them again.
  expect(least(1600) / least(200)).toBeLessThan(40);
});
