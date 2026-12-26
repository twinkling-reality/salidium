import type { CommandChanges, StoredEvent, ToolResult } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { isUnchecked, projectSession } from '../projections/projectSession.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { createInitialState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';

const ROOT = '/work/shop';
const PASS = ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n';
const FAIL = ' Test Files  1 failed (1)\n      Tests  2 failed | 10 passed (12)\n';

type Step =
  | { edit: string }
  /** The edit tool makes this file, or removes it. */
  | { makes: string }
  | { removes: string }
  | {
      run: string;
      background?: true;
      prints?: string;
      exit?: number;
      /** The same, as Codex reports it: the call completed. */
      completedWith?: number;
      /** What a hook of Codex reported before that, which knows no exit code. */
      hook?: true;
      /** A hook of Claude Code told the same before its transcript did. */
      twice?: true;
      stopped?: 'interrupted' | 'timedOut';
      refused?: true;
      /** The files the agent's own tool recorded, by their names in the project. */
      recorded?: string[];
      changed?: Partial<CommandChanges>;
    };

function view(...steps: Step[]) {
  const b = new EventBuilder('claude-code:writes');
  const state = createInitialState({
    sessionId: 'claude-code:writes',
    provider: 'claude-code',
    providerSessionId: 'writes',
    cwd: ROOT,
  });
  const events: StoredEvent[] = [b.sessionStarted(ROOT), b.turnStarted('Work on the shop')];
  steps.forEach((step, index) => {
    const id = `c${index}`;
    if ('edit' in step) {
      events.push(...b.edit(id, `${ROOT}/${step.edit}`, 3, 1));
      return;
    }
    if (!('run' in step)) {
      const change = 'makes' in step ? 'add' : 'delete';
      const path = `${ROOT}/${'makes' in step ? step.makes : step.removes}`;
      const lines = { linesAdded: 0, linesRemoved: 0, applied: true };
      const changes = [{ path, change, ...lines } as const];
      events.push(b.toolCompleted(id, 'Edit', { kind: 'fileChanges', changes }));
      return;
    }
    const { run: command, background } = step;
    events.push(b.toolCalled(id, 'Bash', { kind: 'command', command, background }));
    const prints = step.prints ?? '';
    if (step.refused) {
      const failed = b.toolFailed(id, 'Bash', 'Refused');
      events.push({ ...failed, cause: 'rejected' } as StoredEvent);
    } else if (step.exit) events.push(b.toolFailed(id, 'Bash', prints, step.exit));
    else {
      const code = step.completedWith;
      const printed = { outputExcerpt: prints, outputChars: prints.length, truncated: false };
      if (step.hook) {
        const exit = { observation: 'unknown' as const };
        const early = b.toolCompleted(id, 'Bash', { kind: 'command', exit, ...printed });
        const source = { provider: 'codex' as const, channel: 'hook' as const };
        events.push({ ...early, id: `${early.id}:hook`, source });
        if (code === undefined) return;
      }
      const result: ToolResult = {
        kind: 'command',
        exit:
          code === undefined
            ? { observation: step.stopped || background ? 'unknown' : 'inferred-success' }
            : { code, observation: 'explicit' },
        ...(step.stopped ? { [step.stopped]: true } : {}),
        ...printed,
        ...(step.recorded
          ? {
              changed: {
                files: step.recorded.map((name) => ({
                  path: `${ROOT}/${name}`,
                  change: 'update' as const,
                  linesAdded: 4,
                  linesRemoved: 2,
                  applied: true,
                })),
                complete: true as const,
                ...step.changed,
              },
            }
          : {}),
      };
      if (step.twice) {
        const first = b.toolCompleted(id, 'Bash', result, Boolean(code));
        const source = { provider: 'claude-code' as const, channel: 'hook' as const };
        events.push({ ...first, id: `${first.id}:hook`, source });
      }
      events.push(b.toolCompleted(id, 'Bash', result, Boolean(code)));
    }
  });
  events.push(b.turnEnded('Done.'));
  const story = events.flatMap((event) => applyEvent(state, event).map(({ summary }) => summary));
  return { ...projectSession(state, Date.parse(state.lastEventAt ?? '') + 1000), story };
}
const paths = (of: ReturnType<typeof view>) =>
  of.changes.files.map((file) => file.path.replace(`${ROOT}/`, '')).sort();

describe('files changed by a command', () => {
  it('stay as they are listed when the record of a copy comes twice', () => {
    const copy = { run: 'cp -R lib/ src/', recorded: ['src/a.ts'], twice: true as const };
    const { files } = view({ edit: 'src/a.ts' }, { run: 'mv src/a.ts src/b.ts' }, copy).changes;
    expect(files.find(({ path }) => path.endsWith('a.ts'))).toMatchObject({ linesAdded: 4 });
  });

  it('are changed files, read from its words and with no line counts', () => {
    const seen = view({ run: "sed -i '' 's/a/b/' src/pay.ts" });
    expect(seen.changes.files).toMatchObject([
      { path: `${ROOT}/src/pay.ts`, inferred: true, linesUnknown: true, verifiedAfter: false },
    ]);
    expect(seen.changes.glance).toBe('At least 1 file changed · 1 command');
    expect(seen.verdict.headline).toBe('At least 1 file changed, unverified');
  });

  it('change nothing about a file the record holds, and are told as what may have happened', () => {
    const seen = view(
      { edit: 'src/pay.ts' },
      { run: 'npx vitest run', prints: PASS },
      { run: "sed -i '' 's/a/b/' src/pay.ts" },
    );
    expect(seen.changes.files).toMatchObject([
      { changeCount: 1, linesAdded: 3, linesRemoved: 1, verifiedAfter: true },
    ]);
    expect(seen.verdict).toMatchObject({
      tone: 'pass',
      because: 'A command may have changed pay.ts after this check.',
    });
    expect(seen.review.items).toEqual([]);
  });

  it('are listed beside recorded files, and no check has to cover them', () => {
    const seen = view(
      { edit: 'src/pay.ts' },
      { run: 'npx vitest run', prints: PASS },
      { run: 'echo a > src/b.ts; echo b > src/c.ts' },
    );
    expect(paths(seen)).toEqual(['src/b.ts', 'src/c.ts', 'src/pay.ts']);
    expect(seen.verified.unverifiedFiles).toEqual([]);
    expect(seen.changes.files.filter(isUnchecked)).toEqual([]);
    expect(seen.verdict).toMatchObject({
      tone: 'pass',
      because: 'A command may have changed b.ts and 1 more file after this check.',
    });
  });

  it('count when the session has nothing else, and the verdict says where they come from', () => {
    const seen = view({ run: 'npx vitest run', prints: PASS }, { run: 'echo a > src/b.ts' });
    expect(seen.verdict).toMatchObject({
      headline: 'At least 1 file changed, unverified',
      tone: 'attention',
    });
    expect(seen.verdict.because).toContain('The file is named by commands');
  });

  it('give way to the record of an edit that is read later', () => {
    const seen = view({ run: 'echo a > src/b.ts' }, { edit: 'src/b.ts' });
    expect(seen.changes.files[0]?.inferred).toBeUndefined();
  });

  it('go along under a new name', () => {
    expect(paths(view({ edit: 'a.ts' }, { run: 'mv a.ts b.ts' }))).toEqual(['b.ts']);
    expect(paths(view({ run: 'jq . b.json > c.json; mv c.json b.json' }))).toEqual(['b.json']);
  });

  it.each<[string, Step[], string[]]>([
    ['refused', [{ run: 'echo a > a.ts', refused: true }], []],
    ['failed', [{ run: 'echo a > a.ts; cp b.ts c.ts', exit: 1 }], ['a.ts', 'c.ts']],
    [
      'waiting for a check that failed',
      [{ run: 'echo a > a.ts; npx vitest run && cp b.ts c.ts', prints: FAIL, exit: 1 }],
      ['a.ts'],
    ],
  ])('of a command that was %s', (_, steps, expected) => {
    expect(paths(view(...steps))).toEqual(expected);
  });
});

describe('a file of the session that a command moves or removes', () => {
  const TESTS = { run: 'npx vitest run', prints: PASS };
  const PAY = { edit: 'src/pay/total.ts' };
  const files = (...steps: Step[]) =>
    view(...steps).changes.files.map(
      (file) =>
        `${file.path.slice(ROOT.length + 1)} +${file.linesAdded} -${file.linesRemoved} ${file.verifiedAfter ? 'checked' : 'open'}`,
    );

  it('is not the file that was checked', () => {
    const moved = { run: 'mv src/pay/total.ts src/sum.ts' };
    expect(files(PAY, TESTS, moved)).toEqual(['src/sum.ts +3 -1 open']);
    expect(files(PAY, moved, TESTS)).toEqual(['src/sum.ts +3 -1 checked']);
    expect(files(PAY, TESTS, { run: 'rm src/pay/total.ts' })).toEqual([
      'src/pay/total.ts +3 -1 open',
    ]);
    // It may not have happened, so the page only says that it may.
    const maybe = view(PAY, TESTS, { run: 'mv -n src/pay/total.ts src/sum.ts' });
    expect(maybe.changes.files.find(({ aside }) => !aside)?.verifiedAfter).toBe(true);
    expect(maybe.verdict.because).toMatch(/may have changed/);
  });

  const KEPT = ['src/pay/total.ts +3 -1 checked'];
  const GONE = ['src/pay/total.ts +3 -1 open'];
  const MOVED = ['src/sum.ts +3 -1 open'];
  const REMOVE = 'rm src/pay/total.ts';
  const MOVE = 'mv src/pay/total.ts src/sum.ts';
  const NO_FILE = 'No such file or directory';
  /** A last step that looks for `no` says that it is not there. */
  const heard = (run: string, prints: string) =>
    /\bls no$/.test(run) ? `${prints}\nls: no: ${NO_FILE}` : prints;

  it.each<[string, string, string[]]>([
    [`${REMOVE}; grep -rn total src`, '', GONE],
    [`${REMOVE} && git diff --exit-code`, 'diff --git a/b.ts b/b.ts', GONE],
    [
      'git rm src/pay/total.ts && git commit -m x',
      "rm 'src/pay/total.ts'\nfatal: unable to detect an address",
      GONE,
    ],
    ['rm src/pay/total.ts src/no.ts', 'rm: src/no.ts: No such file or directory', GONE],
    [`cd ${ROOT} && ${REMOVE}; ls no`, '', GONE],
    [`${MOVE}; grep -rn total.ts src`, '', MOVED],
    [`${MOVE} && npx vitest run`, FAIL, MOVED],
    [`${MOVE} && npx tsc -p .`, "src/a.ts(1,1): error TS2307: no './total'", MOVED],
    [REMOVE, 'rm: src/pay/total.ts: Permission denied', KEPT],
    [REMOVE, '', KEPT],
    [`test -f src/no.ts && ${REMOVE}`, '', KEPT],
    [`mkdir -p out && ${REMOVE} && ls no`, '', GONE],
    [REMOVE, "rm: cannot remove 'src/pay/total.ts': Read-only file system", KEPT],
    ['cd src/pay && rm total.ts', 'bash: line 1: rm: total.ts: Permission denied', KEPT],
    [`cd ../shop && ${REMOVE}`, 'cd: no such file or directory: ../shop', KEPT],
    ['git rm src/pay/total.ts src/no.ts', "fatal: pathspec 'src/no.ts' did not match any", KEPT],
    [
      'git rm src/pay/total.ts',
      'error: the following file has local modifications:\n    src/pay/total.ts',
      KEPT,
    ],
    [
      'mv src/pay/total.ts src/no/sum.ts',
      'mv: rename src/pay/total.ts to src/no/sum.ts: No such file or directory',
      KEPT,
    ],
    ['mv src/pay/total.ts src/no/', "mv: target 'src/no': No such file or directory", KEPT],
    ['rm src/*.bak src/pay/total.ts', '(eval):1: no matches found: src/*.bak', KEPT],
    [`${REMOVE}; rm src/*.bak`, '(eval):1: no matches found: src/*.bak', GONE],
    [`${REMOVE}; echo (`, "(eval):1: parse error near `)'", KEPT],
  ])('is judged by what an ended command printed, not by its last step: %s, %s', (...given) => {
    const [run, said, expected] = given;
    const prints = heard(run, said);
    expect(files(PAY, TESTS, { run, prints, exit: 1 })).toEqual(expected);
    expect(files(PAY, TESTS, { run, prints, completedWith: 1 })).toEqual(expected);
    expect(files(PAY, TESTS, { run, prints, completedWith: 1, hook: true })).toEqual(expected);
  });

  const [TOTAL, SUM] = ['src/pay/total.ts', 'src/sum.ts'];

  it.each<[string, string, number, string[]]>([
    // The shell leaves out the step whose pattern fits nothing, and goes on.
    [`ls *.map; ${REMOVE}`, '(eval):1: no matches found: *.map', 0, GONE],
    [`rm -f src/*.bak\n${MOVE}\nls no`, '(eval):1: no matches found: src/*.bak', 1, MOVED],
    [`cat *.map | head -3; ${REMOVE}`, 'zsh:1: no matches found: *.map', 0, GONE],
    [
      `ls *.map; ls *.map && ${REMOVE}; ls`,
      'zsh:1: no matches found: *.map\nzsh:1: no matches found: *.map',
      0,
      KEPT,
    ],
    [`ls *.map && ${REMOVE}; echo done`, '(eval):1: no matches found: *.map', 0, KEPT],
    // The first one can have taken away what the second one looks for.
    [`${REMOVE} src/*.bak; ls src/*.bak`, '(eval):1: no matches found: src/*.bak', 1, GONE],
    // What the shell does itself ends all of it.
    [`echo *.map; ${REMOVE}; ls`, '(eval):1: no matches found: *.map', 1, KEPT],
    [`for f in *.map; do cat $f; done; ${REMOVE}`, 'zsh:1: no matches found: *.map', 1, KEPT],
    [`echo *.map | head; ${REMOVE}; ls no`, '(eval):1: no matches found: *.map', 1, GONE],
    [`(echo *.map); ${REMOVE}; ls no`, '(eval):1: no matches found: *.map', 1, GONE],
    // Git complains of one step.
    [
      `git add no.ts; git rm ${TOTAL}; echo ok`,
      "fatal: pathspec 'no.ts' did not match any",
      0,
      GONE,
    ],
    [`git rm ${TOTAL}; git checkout no; ls`, "error: pathspec 'no' did not match any", 0, GONE],
    [
      `git rm src/b.ts; git rm ${TOTAL}; echo ok`,
      'error: the following file has local modifications:\n    src/b.ts\n(use --cached to keep it)',
      0,
      GONE,
    ],
    [
      `git mv ${TOTAL} ${SUM}; git add ${TOTAL}`,
      `fatal: pathspec '${TOTAL}' did not match any`,
      1,
      MOVED,
    ],
    [`${REMOVE}; git add ${TOTAL}`, `fatal: pathspec '${TOTAL}' did not match any files`, 1, GONE],
    [`git add no.ts && git rm ${TOTAL}; ls`, "fatal: pathspec 'no.ts' did not match any", 0, KEPT],
    [`git rm ${TOTAL} no.ts; echo ok`, "fatal: pathspec 'no.ts' did not match any files", 0, KEPT],
    [`git rm ${TOTAL}; echo ok`, 'fatal: not a git repository', 0, KEPT],
    [
      `git mv src/no.ts ${TOTAL} lib; echo ok`,
      'fatal: bad source, source=src/no.ts, destination=lib/no.ts',
      0,
      KEPT,
    ],
    [`git mv ${TOTAL} b.ts lib; echo ok`, "fatal: destination 'lib' is not a directory", 0, KEPT],
    // One folder was not there, another was.
    [`cd app; cd ${ROOT} && ${REMOVE}; ls`, '(eval):cd:1: no such file or directory: app', 0, GONE],
    [`cd app && ls; cd ${ROOT} && ${REMOVE}; ls`, `sh: line 0: cd: app: ${NO_FILE}`, 0, GONE],
    [`cd ${ROOT}/no && rm ../${TOTAL}; ls`, `zsh:cd:1: not a directory: ${ROOT}/no`, 0, KEPT],
    [
      'cd app; cd src/pay && rm total.ts; ls',
      '(eval):cd:1: no such file or directory: app',
      0,
      GONE,
    ],
    [`cd app; ${MOVE}; ls`, '(eval):cd:1: no such file or directory: app', 0, MOVED],
    // Either of them can have failed.
    ['cd src && cd src; rm pay/total.ts', 'zsh:cd:1: no such file or directory: src', 0, KEPT],
    [`cd app 2>&1 | cat; ${REMOVE}`, `bash: line 0: cd: app: ${NO_FILE}`, 0, GONE],
    [`cd app && ${REMOVE}; ls`, '(eval):cd:1: no such file or directory: app', 0, KEPT],
    ['cd app; cd src/pay; rm total.ts', '(eval):cd:1: no such file or directory: src/pay', 0, KEPT],
    [`cd app && npm start; ls && ${REMOVE}`, 'sh: line 0: cd: web: Not a directory', 0, KEPT],
    // The same last name is no name of the file.
    ['rm total.ts; rm src/pay/total.ts', `rm: total.ts: ${NO_FILE}`, 0, GONE],
    [`rm total.ts ${TOTAL}; echo ok`, `rm: cannot remove 'total.ts': ${NO_FILE}`, 0, GONE],
    [`cd src; rm ${TOTAL}; rm pay/total.ts; ls`, `rm: ${TOTAL}: ${NO_FILE}`, 0, GONE],
    [`rm "src/a total.ts" ${TOTAL}; ls`, `rm: src/a total.ts: ${NO_FILE}`, 0, GONE],
    [`mv total.ts lib/; ${MOVE}; ls`, `mv: rename total.ts to lib/total.ts: ${NO_FILE}`, 0, MOVED],
    // The second try finds nothing, because the first one worked.
    [`git rm -q ${TOTAL}; ${REMOVE}; echo ok`, `rm: ${TOTAL}: ${NO_FILE}`, 0, GONE],
    [`${REMOVE}; ${REMOVE}; ls`, `rm: ${TOTAL}: ${NO_FILE}\nrm: ${TOTAL}: ${NO_FILE}`, 0, KEPT],
    // The step it waited for complained.
    [`mkdir lib && ${MOVE} && echo ok`, 'mkdir: lib: File exists', 1, KEPT],
    [`make no && ${REMOVE} && ls`, "make: *** No rule to make target `no'.  Stop.", 2, KEPT],
    [`rm src/no.ts && ${REMOVE} && ls`, `rm: src/no.ts: ${NO_FILE}`, 1, KEPT],
    [`mkdir lib; ${REMOVE}; ls no`, 'mkdir: lib: File exists', 1, GONE],
    [`mkdir a && ${REMOVE} && mkdir lib`, 'mkdir: lib: File exists', 1, GONE],
    [`ls no | head && ${REMOVE}; echo ok`, `ls: no: ${NO_FILE}`, 0, GONE],
    // The shell read nothing of it, or nothing of a script that it ran.
    [`${REMOVE}; echo "it is`, '(eval):1: unmatched "', 1, KEPT],
    [
      `./x.sh; ${REMOVE}; ls no`,
      "./x.sh: line 3: syntax error near unexpected token `fi'",
      1,
      GONE,
    ],
  ])('is judged by what is said of its own step: %s, %s', (run, said, code, expected) => {
    const prints = heard(run, said);
    const left = (...steps: Step[]) =>
      files(PAY, TESTS, ...steps).filter((file) => /^src\/(?:pay\/total|sum)\.ts /.test(file));
    expect(left({ run, prints, ...(code ? { exit: code } : {}) })).toEqual(expected);
    expect(left({ run, prints, completedWith: code })).toEqual(expected);
    expect(left({ run, prints, completedWith: code, hook: true })).toEqual(expected);
  });

  const NOTE = `cat > notes.txt <<'EOF'\n${'a line; of a note\n'.repeat(100)}EOF\n`;

  /** What a script says that looks for many files. */
  const LOOKED = Array.from({ length: 300 }, (_, n) => `cat: ${n}.ts: ${NO_FILE}\n`).join('');

  /** What the page says of a file: that it is gone, that it may have changed, or nothing. */
  const fate = (step: Step, name = TOTAL) => {
    const { files: rows } = view(PAY, { edit: 'total.ts' }, TESTS, step).changes;
    const file = rows.find(({ path }) => path === `${ROOT}/${name}`);
    if (!file || file.kinds.includes('delete')) return 'gone';
    return file.mayHaveChanged === undefined ? 'there' : 'open';
  };

  it.each<[string, string, number, 'gone' | 'open' | 'there']>([
    // A step before it may have ended the command.
    [
      `cd app || exit 1\n${REMOVE}\ngit add -A`,
      '(eval):cd:1: no such file or directory: app',
      1,
      'there',
    ],
    [`[ -d app ] || exit 1; ${REMOVE}; ls no`, 'a', 1, 'there'],
    [
      `git diff --quiet || { echo dirty; exit 1; }; ${REMOVE}; git commit -qm x`,
      'dirty',
      1,
      'open',
    ],
    [`if [ -d app ]; then exit 1; fi; ${REMOVE}; npm run lint`, '', 1, 'open'],
    [`(cd app || exit 1; rm a.ts); ${REMOVE}; ls`, `bash: line 0: cd: app: ${NO_FILE}`, 0, 'gone'],
    [`command -v pdm || exit 1; ${REMOVE}; ls`, '/bin/pdm', 0, 'gone'],
    // A pattern that fits nothing is told with its braces, its variables and its `~` replaced.
    [`rm -f ${TOTAL} src/*.{bak,orig}`, '(eval):1: no matches found: src/*.bak', 1, 'there'],
    [`rm -f ${TOTAL} src/*.{bak,orig}; echo ok`, 'zsh:1: no matches found: src/*.bak', 0, 'there'],
    [
      `D=src; rm -f $D/pay/total.ts $D/*.bak; ls`,
      '(eval):1: no matches found: src/*.bak',
      0,
      'there',
    ],
    [`rm ${TOTAL} src/none?.ts`, '(eval):1: no matches found: src/none?.ts', 1, 'there'],
    [`rm -f ~/x/*.map ${TOTAL}`, '(eval):1: no matches found: /Users/ada/x/*.map', 1, 'there'],
    // The words of a long command are read before it is cut.
    [`${NOTE}mkdir lib && ${MOVE} && git add -A`, 'mkdir: lib: File exists', 1, 'there'],
    [`${NOTE}rm src/no.ts && ${REMOVE} && ls`, `rm: src/no.ts: ${NO_FILE}`, 1, 'there'],
    // Two steps with the same program.
    [`ls src && ls web && ${REMOVE} && ls`, `pay\nls: web: ${NO_FILE}`, 1, 'there'],
    [`mkdir -p a1 && mkdir lib && ${MOVE} && ls`, 'mkdir: lib: File exists', 1, 'there'],
    // One of several folders was not there.
    [
      `for d in none src/pay; do cd ${ROOT}/$d && rm total.ts; done; ls`,
      `(eval):cd:1: no such file or directory: ${ROOT}/none`,
      0,
      'open',
    ],
    [
      'cd none || mkdir none && cd none && rm ../src/pay/total.ts; ls',
      '(eval):cd:1: no such file or directory: none',
      0,
      'open',
    ],
    [
      'cd none; mkdir none; cd none && rm ../src/pay/total.ts; ls',
      '(eval):cd:1: no such file or directory: none',
      0,
      'open',
    ],
    // Codex stops at the first step that fails, and Claude Code goes on.
    [`set -e\ncd none\n${REMOVE}\nls`, `bash: line 1: cd: none: ${NO_FILE}`, 1, 'there'],
    [`set -euo pipefail; mkdir lib; ${REMOVE}; ls`, 'mkdir: lib: File exists', 0, 'gone'],
    // Git does all of a step or nothing, and names a file from the top of the project.
    [`git rm -q ${TOTAL} src/b.ts 2>/dev/null`, '', 1, 'open'],
    [
      `git mv total.ts lib/; git mv ${TOTAL} lib/; echo ok`,
      'fatal: not under version control, source=total.ts, destination=lib/total.ts\nok',
      0,
      'gone',
    ],
    [
      'git -C /usr status; git rm -q src/pay/total.ts; ls',
      'fatal: not a git repository',
      0,
      'open',
    ],
    [
      `git rm ${TOTAL} && git commit -m x && git push`,
      "rm 'src/pay/total.ts'\n[main a5d9f3f] x\nfatal: no",
      1,
      'gone',
    ],
    // What was thrown away or cut says nothing.
    [`${REMOVE} 2>/dev/null; ls`, '', 0, 'open'],
    [`{ ${REMOVE}; ls; } 2>/dev/null; ls`, '', 0, 'open'],
    [`${REMOVE} 2>&1 | tail -3`, '', 0, 'open'],
    [`{ ${REMOVE}; ls; } 2>&1 | tail -1`, 'src', 0, 'open'],
    [`ls && ${REMOVE} & ls`, 'src', 0, 'open'],
    [
      `cat a.log; git rm ${TOTAL}; cat b.log; false`,
      'a\n… [9000 chars omitted by Salidium] …\nb',
      1,
      'open',
    ],
    [`${REMOVE}; npm run lint`, 'a\n… [9000 chars omitted by Salidium] …\nb', 1, 'gone'],
    // A script of the project complains of its own.
    [`mkdir -p lib && npm run tidy && ${MOVE} && ls`, 'mkdir: lib: File exists\nsrc', 0, 'gone'],
    [`npm run tidy; ${REMOVE}; ls`, `rm: src/no.ts: ${NO_FILE}\nsrc`, 0, 'open'],
    [
      'cd src && bash tidy.sh && rm pay/total.ts && ls',
      `tidy.sh: line 1: cd: src: ${NO_FILE}`,
      0,
      'gone',
    ],
    [`${REMOVE}; npm run build; ls`, `sh: ${TOTAL}: ${NO_FILE}\nsrc`, 0, 'open'],
    [`echo "rm: ${TOTAL}: is gone"; ${REMOVE}; ls`, `rm: ${TOTAL}: is gone\nsrc`, 0, 'open'],
    [`git mv ${TOTAL} src/b.ts && cargo test`, 'error: test failed, to rerun pass', 101, 'gone'],
    // Git says each of these only of a file that is there; of a missing one it says "bad source".
    ...[
      'not under version control',
      'destination exists',
      'destination directory does not exist',
    ].map((why): [string, string, number, 'there'] => [
      `git mv ${TOTAL} src/b.ts; ls`,
      `fatal: ${why}, source=${TOTAL}, destination=src/b.ts\nsrc`,
      0,
      'there',
    ]),
    [
      `git mv ${TOTAL} src/b.ts; ls`,
      `fatal: bad source, source=${TOTAL}, destination=src/b.ts\nsrc`,
      0,
      'open',
    ],
    // The shell only warns, and Git speaks of its own files.
    [`${REMOVE}; ls`, 'bash: warning: setlocale: LC_ALL: cannot change locale (C)', 0, 'gone'],
    [`git rm ${TOTAL}; ls`, "fatal: Unable to create 'x/index.lock': File exists.", 0, 'open'],
    // It stands behind much else, or behind a text that ends no line.
    [`npm run lint; ${REMOVE}; ls`, `${LOOKED}rm: ${TOTAL}: Permission denied`, 0, 'there'],
    [`printf 'removing '; ${REMOVE}; ls`, `removing rm: ${TOTAL}: Permission denied`, 0, 'there'],
    // A step before it says in words of its own that it failed, or nothing.
    [
      `git add dist && ${REMOVE}; ls`,
      'The following paths are ignored by one of your .gitignore files:\ndist',
      0,
      'there',
    ],
    [`rm $(git ls-files no) && ${REMOVE}; ls`, 'usage: rm [-f | -i] file ...', 0, 'open'],
    [`cp -n src/a.ts src/b.ts && ${REMOVE}; ls`, 'src', 0, 'open'],
    // It waits for a step that has to fail.
    [`! ls src/no.ts && ${REMOVE}; echo ok`, `ls: src/no.ts: ${NO_FILE}\nok`, 0, 'gone'],
    // One of two tries may have worked.
    [`${REMOVE}; ${REMOVE}`, `rm: ${TOTAL}: ${NO_FILE}`, 1, 'open'],
    [`${MOVE}; mkdir -p src; ${MOVE}; ls`, `mv: rename ${TOTAL} to ${SUM}: ${NO_FILE}`, 0, 'open'],
    [`until ${REMOVE}; do chmod u+w src; done`, `rm: ${TOTAL}: Permission denied`, 0, 'open'],
    [
      `${REMOVE}; sudo -n rm ${TOTAL}`,
      `rm: ${TOTAL}: Permission denied\nsudo: a password is required`,
      1,
      'open',
    ],
    // A later step may have made the file again.
    [`${REMOVE}; cp old/*.ts src/pay/; ls`, 'src', 0, 'open'],
    [`${REMOVE}; mv old/* src/pay; ls`, 'src', 0, 'open'],
    [`${REMOVE} && ln -s ../b.ts ${TOTAL}; ls`, 'src', 0, 'open'],
    [`${REMOVE} && npm run gen`, '', 0, 'open'],
    [`git rm -q ${TOTAL}; git reset --hard; ls`, 'src', 0, 'open'],
    [`${REMOVE} && npm run codegen`, '', 0, 'open'],
    [`${REMOVE}; node scripts/prepare.mjs`, '', 0, 'open'],
    // A build leaves the source as it is.
    [`${REMOVE} && npm run build`, '', 0, 'gone'],
    [`${REMOVE}; node scripts/build.mjs`, '', 0, 'gone'],
    [`${REMOVE} && npx prettier --write src`, '', 0, 'gone'],
    [`${REMOVE} && npm test`, PASS, 0, 'gone'],
    [`npm run gen && ${REMOVE}`, '', 0, 'gone'],
    // The file has its new name for sure, and Git may have put the old one beside it.
    [`${MOVE}; git restore .; ls`, 'src', 0, 'there'],
    [`${MOVE}; git checkout -q main; ls`, 'src', 0, 'open'],
    // What such a step changes has to be there.
    [`${REMOVE}; sed -i '' s/a/b/ ${TOTAL}; ls`, `sed: ${TOTAL}: ${NO_FILE}\nsrc`, 0, 'open'],
    [
      `${REMOVE}; perl -pi -e s/a/b/ src/b.ts ${TOTAL}`,
      `Can't open ${TOTAL}: ${NO_FILE}`,
      0,
      'open',
    ],
    [`${REMOVE}; touch -c ${TOTAL}`, '', 0, 'open'],
    [`git mv ${TOTAL} src/sum.ts && npm run gen`, '', 0, 'gone'],
    // `rm` can stand for `rm -i`, which asks, and nobody answers.
    [`${REMOVE}; ls`, `remove ${TOTAL}? src`, 0, 'open'],
    [`yes | rm -i ${TOTAL}; ls`, `remove ${TOTAL}? src`, 0, 'open'],
    [`rm -i ${TOTAL} 2>/dev/null`, '', 0, 'open'],
    // Most records lose the blanks at the end of a line.
    [REMOVE, `remove ${TOTAL}?`, 0, 'open'],
    [`${REMOVE}; echo 'did it remove it?'`, 'did it remove it?', 0, 'gone'],
    // A list of things to do asks too, and not about this file.
    [`${REMOVE}; cat TODO.md`, 'remove the old rates?', 0, 'gone'],
    [`${REMOVE} && gh issue view 3`, 'title: replace the table?\nstate: OPEN', 0, 'gone'],
    [`${REMOVE}; cat TODO.md`, 'remove total.ts?', 0, 'open'],
    [`${REMOVE}; cat TODO.md`, 'remove [contents suppressed]?', 0, 'open'],
    [`rm src/pay/*.ts; ls`, 'remove src/pay/a.ts? src', 0, 'open'],
    [`rm src/a.ts && ${REMOVE}; ls`, `remove src/a.ts? remove ${TOTAL}? src`, 0, 'open'],
    [
      `rm src/a.ts ${TOTAL}; ls`,
      `rm: remove regular file 'src/a.ts'? rm: remove regular file '${TOTAL}'? src`,
      0,
      'open',
    ],
    // What the shell says of no step can be about any of them, or about none.
    [
      'rm src/b.ts; rm src/pay/*.ts; ls',
      '(eval):1: nice(5) failed: operation not permitted\nsrc',
      0,
      'open',
    ],
    // It passes without having removed it.
    [`git rm -q --ignore-unmatch ${TOTAL}; ls`, 'src', 0, 'open'],
    [`rm() { echo "no $*"; }; ${REMOVE}`, `no ${TOTAL}`, 0, 'open'],
    [`exec ls; ${REMOVE}`, 'src', 0, 'open'],
    // It is gone when the test does not find it, too.
    [`[ -f ${TOTAL} ] && ${REMOVE}; ls`, 'src', 0, 'gone'],
    [`eval "${REMOVE}"; echo ok`, 'ok', 0, 'open'],
    ['git ls-files src/pay | xargs git rm -q', '', 0, 'open'],
    [`F="${TOTAL} src/b.ts"; rm $F; ls`, 'src', 0, 'open'],
    [`for f in ${TOTAL} src/b.ts; do rm "$f"; done`, '', 0, 'open'],
  ])('is gone only when the record proves it: %s, %s', (run, prints, code, expected) => {
    expect(fate({ run, prints, ...(code ? { exit: code } : {}) })).toBe(expected);
    expect(fate({ run, prints, completedWith: code })).toBe(expected);
    expect(fate({ run, prints, completedWith: code, hook: true })).toBe(expected);
  });

  it('is said to be gone perhaps until it is written again, whatever check passes', () => {
    const told = (...steps: Step[]) => view(PAY, ...steps).changes.files[0]?.mayHaveChanged;
    const open = { run: `${REMOVE} 2>/dev/null; ls` };
    // That it may be gone says more than that a command came after its check.
    expect(told(TESTS, open)).toBe('A command may have moved or removed total.ts.');
    expect(told(open)).toBe('A command may have moved or removed total.ts.');
    expect(told(open, TESTS)).toBe('A command may have moved or removed total.ts.');
    expect(told(open, { edit: TOTAL }, TESTS)).toBeUndefined();
    expect(told({ run: `mv src/b.ts ${TOTAL} 2>/dev/null; ls` }, TESTS)).toBeUndefined();
  });

  it.each<[string, string, boolean]>([
    [`cp no ${TOTAL}`, 'cp: no: No such file or directory\nsrc', true],
    [`mv no ${TOTAL}`, 'mv: no: No such file or directory\nsrc', true],
    [`mv src/b.ts ${TOTAL} 2>/dev/null`, 'src', true],
    [`test -d no && touch ${TOTAL}`, 'src', true],
    [`touch ${TOTAL}`, 'src', false],
    [`mv src/b.ts ${TOTAL}`, 'src', false],
    [`cat > ${TOTAL} <<'E'\nx\nE`, 'src', false],
  ])('is only there again when a later step put it there for sure: %s', (again, prints, isGone) => {
    const said = (name: string) => {
      const run = `rm ${name}\n${again.replaceAll(TOTAL, name)}\nls`;
      const step = { run, prints: prints.replaceAll(TOTAL, name) };
      const rows = view(PAY, step, TESTS).changes.files;
      return rows.find(({ path }) => path === `${ROOT}/${name}`);
    };
    const [known, other] = [said(TOTAL), said('src/other.ts')];
    const isSaid = (row?: typeof known) =>
      row?.kinds.includes('delete') || row?.mayHaveChanged !== undefined;
    expect([isSaid(known), isSaid(other)]).toEqual([isGone, isGone]);
  });

  const SNAP = 'src/__snapshots__/pay.test.ts.snap';

  it('may have been written again by the tests behind it when it is a snapshot', () => {
    const seen = (name: string, run: string) => {
      const [file] = view({ edit: name }, { run, prints: PASS }).changes.files;
      return file?.kinds.includes('delete') ? 'gone' : file?.mayHaveChanged;
    };
    const open = 'A command may have moved or removed pay.test.ts.snap.';
    expect(seen(SNAP, `rm ${SNAP} && npx vitest run`)).toBe(open);
    expect(seen(SNAP, `rm ${SNAP}; npx tsc --noEmit`)).toBe('gone');
    expect(seen(SNAP, `npx vitest run && rm ${SNAP}`)).toBe('gone');
    expect(seen(TOTAL, `${REMOVE} && npx vitest run`)).toBe('gone');
  });

  it.each<[string, string, string, 'gone' | 'open' | 'there']>([
    ['npm run codegen', TOTAL, '', 'open'],
    ['npm run build', TOTAL, '', 'gone'],
    ['npm test', TOTAL, PASS, 'gone'],
    ['npm test', SNAP, PASS, 'open'],
    ['npx prettier --write .', TOTAL, '', 'gone'],
    ['git status --short', TOTAL, '', 'gone'],
    ['git checkout -q main', TOTAL, '', 'open'],
    // Git names a file that it does not know, and then it passes no more.
    [`git checkout ${TOTAL}`, TOTAL, '', 'there'],
    [`git status && git restore ${TOTAL}`, TOTAL, '', 'there'],
    [`cat > ${TOTAL} <<'E'\na; b\nE`, TOTAL, '', 'there'],
    [`git restore ${TOTAL}; ls`, TOTAL, 'src', 'there'],
    [`test -f no || git restore ${TOTAL}`, TOTAL, '', 'open'],
    [`cd src && git restore pay/total.ts; ls`, TOTAL, 'pay', 'there'],
    [
      `cd no && git restore ${TOTAL}; ls`,
      TOTAL,
      `(eval):cd:1: no such file or directory: no`,
      'gone',
    ],
    [`mv src/old.ts ${TOTAL}`, TOTAL, '', 'there'],
    [`mv src/old.ts ${TOTAL} 2>/dev/null; ls`, TOTAL, 'src', 'open'],
    [`git checkout ${TOTAL} && npm run build`, TOTAL, '', 'there'],
    [`npm run build && rm ${TOTAL}`, TOTAL, '', 'gone'],
  ])(
    'is not said to be gone when a later command can have made it again: %s, %s',
    (run, name, prints, expected) => {
      const seen = (removed: Step, later: Step) => {
        const { changes } = view({ edit: name }, TESTS, removed, later);
        const file = changes.files.find(({ path }) => path === `${ROOT}/${name}`);
        if (file?.kinds.includes('delete')) return 'gone';
        return file?.mayHaveChanged?.includes('moved or removed') ? 'open' : 'there';
      };
      for (const removed of [
        { run: `rm ${name}` },
        { run: `git rm -q ${name} && git commit -qm x` },
      ]) {
        expect(seen(removed, { run, prints })).toBe(expected);
        expect(seen(removed, { run, prints, completedWith: 0 })).toBe(expected);
        expect(seen(removed, { run, prints, completedWith: 0, hook: true })).toBe(expected);
      }
    },
  );

  it('may be there again under the name that it had', () => {
    const told = (...steps: Step[]) =>
      view(PAY, ...steps)
        .changes.files.map(({ path, inferred, mayHaveChanged = 'sure' }) => {
          const says = inferred ? 'perhaps' : mayHaveChanged.replace(/^.* may have /, '');
          return `${path.slice(ROOT.length + 1)} ${says}`;
        })
        .sort();
    const moved = { run: MOVE };
    const back = 'mv src/sum.ts src/pay/total.ts';
    const maybe = { run: `${back} 2>/dev/null; ls` };
    const OLD = ['src/pay/total.ts moved or removed total.ts.'];
    expect(told(moved, maybe)).toEqual(OLD);
    expect(told(moved, { ...maybe, hook: true, completedWith: 0 })).toEqual(OLD);
    const folder = { run: 'mv src/pay src/bill' };
    expect(told(folder, { run: 'mv src/bill src/pay 2>/dev/null; ls' })).toEqual(OLD);
    expect(told(moved, { run: back })).toEqual(['src/pay/total.ts sure']);
    for (const run of ['git restore .', 'git reset --hard; ls']) {
      const both = ['src/pay/total.ts perhaps', 'src/sum.ts sure'];
      expect(told(moved, { run })).toEqual(both);
      expect(told(moved, { run }, { run })).toEqual(both);
      // Then the last commit has it under its new name.
      expect(told(moved, { run: 'git add -A && git commit -qm x' }, { run })).toEqual([
        'src/sum.ts sure',
      ]);
    }
    const all = { run: 'mv src/sum.ts src/all.ts' };
    expect(told(moved, all, { run: 'git restore .' })).toEqual([
      'src/all.ts sure',
      'src/pay/total.ts perhaps',
    ]);
    // Git knows nothing of a file that was made here, before a commit has seen it.
    expect(
      paths(view({ makes: 'a.mjs' }, { run: 'mv a.mjs b.mjs' }, { run: 'git restore .' })),
    ).toEqual(['b.mjs']);
  });

  it('stays gone for a build when the edit tool removed it, and not for Git', () => {
    const kinds = (run: string) =>
      view(PAY, { removes: TOTAL }, { run }).changes.files.map((file) => file.kinds);
    expect(kinds('npm run build')).toEqual([['update', 'delete']]);
    expect(kinds('git checkout .')).toEqual([['update']]);
  });

  it('stays gone when the build that could make it again waited for a check that failed', () => {
    const build = { run: 'npm test && npm run build', prints: FAIL, exit: 1 };
    expect(view(PAY, { run: REMOVE }, build).changes.files[0]?.kinds).toEqual(['update', 'delete']);
  });

  it('that the session made comes back only from a commit that has it', () => {
    const own = { makes: 'try.mjs' };
    const removed = { run: 'rm try.mjs' };
    const commit = { run: 'git add -A && git commit -qm x' };
    const left = (...steps: Step[]) => paths(view(PAY, own, ...steps));
    for (const run of ['npm run build', 'npm install', 'git pull', 'git reset --hard HEAD~1']) {
      expect(left(removed, { run })).toEqual([TOTAL]);
      expect(left(removed, commit, { run })).toEqual([TOTAL]);
      const isBack = run.startsWith('git ');
      expect(left(commit, removed, { run })).toEqual(isBack ? [TOTAL, 'try.mjs'] : [TOTAL]);
    }
    expect(left({ run: 'rm try.mjs && npm run build' })).toEqual([TOTAL]);
    expect(left(removed, { run: 'cp old.mjs try.mjs' })).toEqual([TOTAL, 'try.mjs']);
  });

  it('keeps its word of doubt however many commands come later', () => {
    const open = { run: `${REMOVE} 2>/dev/null; ls` };
    const builds = Array.from({ length: 60 }, () => ({ run: 'npm run build' }));
    const { changes } = view(PAY, open, ...builds, TESTS);
    expect(changes.files.map(({ mayHaveChanged }) => mayHaveChanged)).toEqual([
      'A command may have moved or removed total.ts.',
    ]);
  });

  it('keeps its word of doubt when a later command says the same of another one many times', () => {
    const open = { run: `${REMOVE} 2>/dev/null; ls` };
    const often = { run: `${'rm b.ts; cp no b.ts 2>/dev/null; '.repeat(60)}ls` };
    const { changes } = view(PAY, { edit: 'b.ts' }, open, often, TESTS);
    expect(changes.files.map(({ mayHaveChanged }) => mayHaveChanged)).toEqual([
      'A command may have moved or removed b.ts.',
      'A command may have moved or removed total.ts.',
    ]);
  });

  it('may be there when a command removes it that goes on in the background', () => {
    const background = true;
    expect(fate({ run: `${REMOVE}; npm run dev`, background })).toBe('open');
    expect(fate({ run: `${REMOVE}; npm run dev`, background, completedWith: 0 })).toBe('open');
    expect(fate({ run: `${REMOVE} && npm run dev`, background, completedWith: 0 })).toBe('gone');
  });

  it.each<[string, string, string[]]>([
    ['a long one', `${NOTE}${REMOVE}; grep -rn total src`, GONE],
    ['a long move', `${NOTE}${MOVE} && npx tsc -p .`, MOVED],
    ['a long one that ends with it', `${NOTE}${REMOVE} 2>/dev/null`, KEPT],
    ['one without output', `${REMOVE} >/dev/null 2>&1`, KEPT],
    ['a move without output', `${MOVE} &>/dev/null`, KEPT],
    ['one with a mark in a name', 'mv src/pay/total.ts "src/sum; new.ts" 2>/dev/null', KEPT],
    ['one with a mark in a text', `${REMOVE} 2>&1; grep -rn "a; b" src`, GONE],
    ['one in a script', `bash -c '${REMOVE}; ls no'`, KEPT],
    ['the only one in a script', `bash -c '${REMOVE}'`, KEPT],
  ])('is judged by the last step of the whole command: %s', (_, run, expected) => {
    const left = (exit: { exit: number } | { completedWith: number }) =>
      files(PAY, TESTS, { run, ...exit }).filter((file) => !file.startsWith('notes.txt'));
    expect(left({ exit: 1 })).toEqual(expected);
    expect(left({ completedWith: 1 })).toEqual(expected);
  });

  it.each([
    [
      `cd ${ROOT}/src && rm pay/total.ts; ls ..; ${NOTE}cd src && ls`,
      '(eval):cd:104: no such file or directory: src',
    ],
    [`${REMOVE} src/*.bak; ${NOTE}ls src/*.bak`, '(eval):104: no matches found: src/*.bak'],
  ])('is not judged by a complaint that can be about the end of a long one: %#', (run, prints) => {
    expect(files(PAY, TESTS, { run, prints, exit: 1 })).toEqual(expect.arrayContaining(GONE));
  });

  it('is not the file that was checked either when a later step may have made it again', () => {
    const [run, twice] = [`${REMOVE}; node scripts/build.mjs`, true as const];
    for (const step of [{ run }, { run, twice }, { run, hook: twice, completedWith: 0 }])
      expect(files(PAY, TESTS, step)).toEqual(GONE);
    expect(files(PAY, TESTS, { run: 'node scripts/build.mjs' })).toEqual(KEPT);
  });

  it('may be gone from a folder of outputs only when the session knows it', () => {
    const [run, webpack] = ['rm build/webpack.dev.js', { edit: 'build/webpack.dev.js' }];
    const { files: known } = view(webpack, { run }).changes;
    expect(known.map((file) => file.mayHaveChanged)).toEqual([
      'A command may have moved or removed webpack.dev.js.',
    ]);
    expect(view(PAY, { run }).changes).toMatchObject({ files: [{ kinds: ['update'] }] });
    expect(view(PAY, { run }).verdict.because).not.toMatch(/may have/);
  });

  it('is not verified any more by a pass from before', () => {
    const { verdict, changes } = view(PAY, TESTS, { run: `${REMOVE}; grep -rn pay src`, exit: 1 });
    expect(verdict).toMatchObject({ tone: 'attention', headline: '1 file changed, unverified' });
    expect(changes.files[0]?.kinds).toEqual(['update', 'delete']);
  });

  it('stays as it was while a record only says that the command came back', () => {
    for (const run of [REMOVE, MOVE]) {
      const seen = view(PAY, TESTS, { run, hook: true });
      expect(seen.verdict.because).toMatch(/may have changed total\.ts/);
      expect(files(PAY, TESTS, { run, hook: true })).toEqual(KEPT);
    }
    for (const run of [REMOVE, MOVE]) {
      const known = view(PAY, TESTS, { run, hook: true, completedWith: 0 });
      const without = ({ changes }: typeof known) =>
        changes.files.map(({ lastChangeSeq: _seq, lastChangedAt: _at, ...file }) => file);
      expect(without(known)).toEqual(without(view(PAY, TESTS, { run })));
      expect(known.changes.unread).toBeUndefined();
      expect(known.verdict.because).not.toMatch(/may have/);
    }
  });

  it.each(['interrupted', 'timedOut'] as const)(
    'is only sure at the start of one %s',
    (stopped) => {
      const after = (run: string) => files(PAY, TESTS, { run, stopped });
      expect(after(`pnpm build && ${REMOVE}`)).toEqual(KEPT);
      expect(after(`pnpm build; ${MOVE}`)).toEqual(KEPT);
      expect(after(`tail -f app.log; ${REMOVE}`)).toEqual(KEPT);
      expect(after(`${MOVE} && pnpm dev`)).toEqual(MOVED);
      expect(after(`cd ${ROOT} && ${REMOVE}; pnpm dev`)).toEqual(GONE);
    },
  );

  it.each<[string, string[]]>([
    [`${MOVE} && mv src/sum.ts src/all.ts`, ['src/all.ts +3 -1 open']],
    [`${MOVE}; rm src/sum.ts`, ['src/sum.ts +3 -1 open']],
    [`rm src/sum.ts; ${MOVE}`, MOVED],
    // Moved away and back.
    [`${MOVE} && mv src/sum.ts src/pay/total.ts`, KEPT],
  ])('is followed through all moves: %s', (run, expected) => {
    expect(files(PAY, TESTS, { run })).toEqual(expected);
    expect(files(PAY, TESTS, { run, hook: true, completedWith: 0 })).toEqual(expected);
  });

  it('goes along with its folder', () => {
    const moved = { run: 'mv src/pay src/bill' };
    expect(files(PAY, moved, TESTS)).toEqual(['src/bill/total.ts +3 -1 checked']);
    const { changes, verdict } = view({ edit: 'src/cart.ts' }, TESTS, moved);
    expect(changes.files.map((file) => file.path)).toEqual([`${ROOT}/src/cart.ts`]);
    expect(verdict.because).toMatch(/^A command that moved a folder ran after this check/);
    // It lies in the other folder, if that is still there.
    const into = view(PAY, { edit: 'src/bill/tax.ts' }, moved);
    expect(paths(into)).toEqual(['src/bill/tax.ts', 'src/pay/total.ts']);
    expect(into.changes.unread?.text).toMatch(/: a command that moved a folder\.$/);
  });

  it('is not marked as deleted any more when it was written again', () => {
    const kinds = (...steps: Parameters<typeof view>) =>
      view(...steps).changes.files.map((file) => file.kinds);
    expect(kinds(PAY, { run: `rm ${TOTAL}` })).toEqual([['update', 'delete']]);
    expect(kinds(PAY, { run: `rm ${TOTAL}` }, PAY)).toEqual([['update']]);
    expect(kinds({ run: `rm ${TOTAL}` }, { makes: TOTAL })).toEqual([['update', 'add']]);
    expect(kinds({ makes: TOTAL }, { run: `rm ${TOTAL}` }, { makes: TOTAL })).toEqual([['add']]);
  });

  it('left its folder that went into another one, or became it, and nobody knows which', () => {
    const run = 'mv src/pay/ src/bill/ && ls src';
    const seen = view(PAY, TESTS, { run });
    expect(paths(seen)).toEqual([TOTAL]);
    expect(seen.changes.files[0]).toMatchObject({
      kinds: ['update', 'delete'],
      mayHaveChanged: 'A command may have moved or removed total.ts.',
    });
    expect(seen.changes.unread?.text).toMatch(/: a command that moved a folder\.$/);
    // It is known when the other folder was there before.
    expect(paths(view(PAY, { run: `mkdir -p src/bill && ${run}` }))).toEqual([
      'src/bill/pay/total.ts',
    ]);
    expect(paths(view(PAY, { edit: 'src/bill/a.ts' }, { run }))).toEqual([
      'src/bill/a.ts',
      'src/bill/pay/total.ts',
    ]);
    expect(paths(view(PAY, { run: 'mv src/pay src/bill && ls src' }))).toEqual([
      'src/bill/total.ts',
    ]);
    const file = (name: string, change: 'add' | 'delete') => ({
      ...{ path: `${ROOT}/${name}`, change, linesAdded: 0, linesRemoved: 0, applied: true },
    });
    const listed = { files: [file(TOTAL, 'delete'), file('src/bill/total.ts', 'add')] };
    expect(paths(view(PAY, { run, recorded: [], changed: listed }))).toEqual(['src/bill/total.ts']);
    // What the session made would not be told at all when it was gone.
    const own = view({ makes: TOTAL }, { run }).changes.files;
    expect(own).toMatchObject([
      { kinds: ['add'], mayHaveChanged: 'A command may have moved or removed total.ts.' },
    ]);
  });

  it.each([
    `python3 -c "import os; os.remove('${TOTAL}')"`,
    `python3 -c "import shutil; shutil.rmtree('src/pay')"`,
    `node -e "require('fs').renameSync('${TOTAL}', 'src/sum.ts')"`,
    `perl -e 'unlink "${TOTAL}"'`,
    'npx rimraf src/pay && ls',
    `mv ${TOTAL} /tmp/ && ls`,
    `mv ${TOTAL} "$TMPDIR/" && ls`,
    'pnpm dlx rimraf@5 src/pay && ls',
    `trash ${TOTAL}`,
    `npx shx rm ${TOTAL}`,
    `python3 -c "import os; os.system('rm ${TOTAL}')"`,
    `node -e "require('child_process').execSync('git rm ${TOTAL}')"`,
    `ruby -e "require 'fileutils'; FileUtils.rm('${TOTAL}')"`,
  ])('may be gone when a program took it, and no check before it tells: %s', (run) => {
    const told = ({ changes }: ReturnType<typeof view>) =>
      changes.files.find(({ path }) => path === `${ROOT}/${TOTAL}`);
    for (const end of [{ run }, { run, completedWith: 0, hook: true as const }]) {
      for (const seen of [view(PAY, end), view(PAY, TESTS, end)])
        expect(told(seen)).toMatchObject({
          kinds: ['update'],
          mayHaveChanged: 'A command may have moved or removed total.ts.',
        });
      expect(view(PAY, TESTS, end, TESTS).changes.files.map(({ path }) => path)).not.toContain(
        `${ROOT}/src/pay`,
      );
    }
    expect(
      told(view(PAY, { run, exit: 127, prints: '(eval):1: command not found: npx' }))?.kinds,
    ).toEqual(['update']);
  });

  it('is another one when its name is a pattern, unless a file has just that name', () => {
    const page = 'src/[id].ts';
    const seen = (edit: string) => view({ edit }, { run: `rm ${page}` }).changes;
    expect(seen(page).files).toMatchObject([{ kinds: ['update', 'delete'] }]);
    expect(seen('src/i.ts').files).toMatchObject([{ kinds: ['update'] }]);
    expect(seen('src/i.ts').unread?.text).toMatch(`: a command on ${page}.`);
  });

  it('is gone when the list of changed files says so, wherever the words move it', () => {
    const files = [
      { path: `${ROOT}/${TOTAL}`, change: 'delete', linesAdded: 0, linesRemoved: 9, applied: true },
    ] as const;
    const run = `mkdir -p x/y && mv ${TOTAL} x/y/ && rm -r x`;
    expect(fate({ run, recorded: [], changed: { files: [...files] } })).toBe('gone');
  });

  it('is not said to be gone either when no record names it and it may be there', () => {
    const told = (step: Step) => {
      const { changes, story } = view(step);
      const lines = story.filter((line) => / with a command$/.test(line));
      return [...changes.files.flatMap(({ kinds }) => kinds), ...lines];
    };
    const open = `${REMOVE} 2>/dev/null; ls`;
    for (const [run, ...expected] of [
      [REMOVE, 'delete', 'Deleted total.ts with a command'],
      [open, 'update', 'May have changed total.ts with a command'],
    ] as const) {
      expect(told({ run })).toEqual(expected);
      expect(told({ run, hook: true, completedWith: 0 })).toEqual(expected);
      // Nobody knows yet how it ended.
      expect(told({ run, hook: true })).toEqual([]);
    }
    expect(told({ run: open, prints: `rm: ${TOTAL}: Permission denied` })).toEqual([]);
  });

  it('is one file in a list that has it as one removed and one added', () => {
    const one = (
      path: string,
      change: 'add' | 'delete' | 'update',
      added: number,
      removed: number,
    ) => ({
      path: `${ROOT}/${path}`,
      change,
      linesAdded: added,
      linesRemoved: removed,
      applied: true,
    });
    const recorded: string[] = [];
    const changed = {
      files: [
        one('src/pay/total.ts', 'delete', 0, 40),
        one('src/bill/total.ts', 'add', 40, 0),
        one('src/pay/tax.ts', 'delete', 0, 9),
        one('src/bill/tax.ts', 'add', 9, 0),
      ],
    };
    const folder = { run: 'git mv src/pay src/bill', recorded, changed };
    expect(files(PAY, folder, TESTS).sort()).toEqual([
      'src/bill/tax.ts +0 -0 checked',
      'src/bill/total.ts +3 -1 checked',
    ]);
    const longer = {
      files: [one('a.ts', 'delete', 0, 40), one('b.ts', 'add', 42, 0)],
    };
    const run = "mv a.ts b.ts; sed -i '' '1i\\\nx' b.ts";
    const { files: rows } = view({ run, recorded, changed: longer }).changes;
    expect(rows.map((row) => [row.path, row.linesAdded, row.linesUnknown])).toEqual([
      [`${ROOT}/b.ts`, 2, true],
    ]);
  });
});

describe('a check and a change in one command', () => {
  const covered = (run: string, prints = PASS) =>
    view({ edit: 'src/a.ts' }, { run, prints }).changes.files.map(({ path, verifiedAfter }) => [
      path.replace(`${ROOT}/src/`, ''),
      verifiedAfter,
    ]);

  it.each<[string, Array<[string, boolean]>]>([
    [
      'echo a > src/b.ts && npx vitest run',
      [
        ['b.ts', true],
        ['a.ts', true],
      ],
    ],
    [
      'npx vitest run; echo a > src/b.ts',
      [
        ['b.ts', false],
        ['a.ts', true],
      ],
    ],
    ['echo a > src/a.ts; npx vitest run; echo b > src/a.ts', [['a.ts', true]]],
  ])('%s', (run, expected) => {
    expect(covered(run)).toEqual(expected);
  });
});

describe('a command that writes files it does not name', () => {
  it('is told with the list, and at a pass that came before it', () => {
    const seen = view(
      { edit: 'src/a.ts' },
      { run: 'npx vitest run', prints: PASS },
      { run: 'npx prettier --write .' },
    );
    expect(seen.changes.unread?.text).toBe(
      'A command may have changed more files: prettier --write.',
    );
    expect(seen.verdict).toMatchObject({
      headline: '12/12 tests passed (vitest)',
      because: 'prettier --write ran after this check and may have changed files.',
    });
  });

  it('is also one that names them with a glob', () => {
    const seen = view(
      { edit: 'src/a.ts' },
      { run: 'npx vitest run', prints: PASS },
      { run: "sed -i '' s/a/b/ src/pages/*.js" },
    );
    expect(paths(seen)).toEqual(['src/a.ts']);
    expect(seen.verdict.because).toBe(
      'A command on src/pages/*.js ran after this check and may have changed files.',
    );
  });

  it('is not told at a pass that came after it', () => {
    const seen = view(
      { edit: 'src/a.ts' },
      { run: 'npx prettier --write . && npx vitest run', prints: PASS },
    );
    expect(seen.verdict.because).toBe(
      'Ran after the last change that is known. At least 1 file changed.',
    );
  });

  it.each([
    ['make build', 'make build'],
    ['make', 'make'],
    ['npm run gen', 'npm run gen'],
    ['pnpm build', 'pnpm build'],
    ['npm run lint:fix', 'npm run lint:fix'],
    ['python3 scripts/colors.py', 'scripts/colors.py'],
    ['sh scripts/release.sh', 'scripts/release.sh'],
    ['./scripts/icons.sh', 'icons.sh'],
    ['node /private/tmp/x/patch.mjs', 'patch.mjs'],
    ['go generate ./...', 'go generate'],
    ['go test ./internal/render -update', 'go test -update'],
    ['npx prisma generate', 'prisma generate'],
    ['find conf.d -name "*.conf" | xargs sed -i s/a/b/', 'xargs sed -i'],
    ['for f in conf.d/*.conf; do sed -i s/a/b/ "$f"; done', 'a command on conf.d/*.conf'],
  ])('makes the number of files a floor: %s', (run, what) => {
    const seen = view({ edit: 'src/a.ts' }, { run });
    expect(seen.changes.unread?.text).toBe(`A command may have changed more files: ${what}.`);
    expect(seen.changes).toMatchObject({
      atLeast: true,
      glance: 'At least 1 file changed (+3 −1) · 1 command',
    });
    // Without any known file there is no number, and the page names the command.
    expect(view({ run }).changes.unrecorded).toContain(`: ${what}.`);
    // The list of the agent's own tool has every file.
    const listed = view({ run, recorded: ['src/a.ts', 'src/b.ts'] });
    expect(listed.changes.atLeast).toBeUndefined();
    expect(listed.changes.glance).toBe('2 files changed (+8 −4) · 1 command');
  });

  it.each([
    'npm test',
    'npm run lint',
    'npm run format:check',
    'npm run dev',
    'make test',
    'make clean lint',
    'sh scripts/check.sh',
    'node --test tests/pay.test.mjs',
    'python3 -m pytest tests/test_pay.py',
    'python3 manage.py test',
    'node server.js',
    'npx tsc --noEmit',
    'cat scripts/colors.py',
    'grep -rn build Makefile',
  ])('is not one that only checks, runs or looks: %s', (run) => {
    const { changes } = view({ edit: 'src/a.ts' }, { run });
    expect(changes.unread?.text).toBeUndefined();
    expect(changes.atLeast).toBeUndefined();
  });

  it('wrote nothing when the tool that lists the changes of a command lists none', () => {
    const first = { run: 'python3 gen.py', recorded: ['src/a.ts'] };
    expect(view(first, { run: 'npm run build' }).changes.atLeast).toBeUndefined();
    // After an error there is no list, and one that only Git moved files in has none either.
    expect(view(first, { run: 'npm run build', exit: 1 }).changes.atLeast).toBe(true);
    expect(view(first, { run: 'git pull && npm run build' }).changes.atLeast).toBe(true);
  });

  it('wrote nothing either when it ran before the first list of its turn', () => {
    const list = { run: 'python3 gen.py', recorded: ['src/a.ts'] };
    const before = view({ run: 'npm run build' }, { run: 'make report' }, list);
    expect(before.changes.atLeast).toBeUndefined();
    expect(before.changes.unread?.text).toBeUndefined();
    expect(view({ run: 'npm run build', exit: 1 }, list).changes.atLeast).toBe(true);
    expect(view({ run: 'git pull && npm run build' }, list).changes.atLeast).toBe(true);
    expect(view({ run: 'npm run build & sleep 1' }, list).changes.atLeast).toBe(true);
    expect(view({ run: 'npx prettier --write .' }, list).changes.atLeast).toBe(true);
  });

  it('is why a session without a named file does not say that nothing changed', () => {
    const seen = view({ run: 'npm install left-pad' });
    expect(seen.verdict.headline).toBe('No edits recorded');
    expect(seen.changes.unrecorded).toBe(
      'No edits recorded by edit tools. Commands ran that change files without naming them: npm install.',
    );
  });
});

describe('files the tool of the agent recorded for a command', () => {
  it('are observed, with their lines, also when no word of the command names them', () => {
    const seen = view({ run: 'python3 gen.py', recorded: ['src/a.ts', 'src/b.ts'] });
    expect(paths(seen)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(seen.changes.glance).toBe('2 files changed (+8 −4) · 1 command');
    expect(seen.changes.files[0]?.inferred).toBeUndefined();
  });

  it('are one file when the command moved it and then wrote it again', () => {
    const seen = view({
      run: "git mv a.svg b.svg; sed -i '' s/a/b/ b.svg; npm run gen",
      recorded: ['a.svg', 'b.svg'],
    });
    expect(paths(seen)).toEqual(['b.svg']);
  });

  it('win over the words: a file that is not among them was not changed', () => {
    expect(paths(view({ run: "sed -i '' s/x/y/ src/a.ts", recorded: [] }))).toEqual([]);
    expect(paths(view({ run: 'echo a > /home/ada/note.md', recorded: [] }))).toHaveLength(1);
    expect(
      paths(view({ run: "sed -i '' s/x/y/ a.ts", recorded: [], changed: { complete: undefined } })),
    ).toEqual(['a.ts']);
  });

  it.each<[string, boolean]>([
    ['python3 gen.py && npx vitest run', true],
    ['npx vitest run; python3 gen.py', false],
    ['npx vitest run -u', true],
    ["sed -i '' s/x/y/ src/a.ts; npx vitest run | tail -5", true],
    ["npx vitest run; sed -i '' s/x/y/ src/a.ts", false],
  ])('stand where the command can have changed them: %s', (run, verifiedAfter) => {
    const seen = view({ run, prints: PASS, recorded: ['src/a.ts'] });
    expect(seen.changes.files).toMatchObject([{ verifiedAfter }]);
  });

  it('are not checked by tests that ran alone, because a person may have edited them', () => {
    const seen = view({ run: 'npx vitest run', prints: PASS, recorded: ['src/a.ts'] });
    expect(seen.changes.files).toMatchObject([{ verifiedAfter: false }]);
  });

  it('are told in number when the list is cut, and close the question what else changed', () => {
    const cut = view({
      run: 'npx prettier --write .',
      recorded: ['a.ts'],
      changed: { complete: undefined, more: 12 },
    });
    expect(cut.changes.unread?.text).toContain('a command that changed 12 more files');
    const whole = view({ run: 'npx prettier --write .', recorded: ['a.ts'] });
    expect(whole.changes.unread).toBeUndefined();
  });

  it('are not the work of the agent when Git brought them', () => {
    const seen = view({ edit: 'a.ts' }, { run: 'git merge main', recorded: ['b.ts', 'c.ts'] });
    expect(paths(seen)).toEqual(['a.ts']);
    expect(seen.changes.unread?.text).toContain('git merge');
  });

  const SED = "sed -i '' s/x/y/ src/a.ts";
  const A = { recorded: ['src/a.ts'] };
  const TWICE: Array<[string, Extract<Step, { run: string }>]> = [
    ['one file', { run: SED, ...A }],
    ['a check after it', { run: `${SED} && npx vitest run`, prints: PASS, ...A }],
    ['a check before it', { run: `npx vitest run && ${SED}`, prints: PASS, ...A }],
    ['a check that failed', { run: `${SED}; npx vitest run | tail -9`, prints: FAIL, ...A }],
    ['no word about it', { run: 'python3 gen.py', recorded: ['src/a.ts', 'src/b.ts'] }],
    ['a moved file', { run: 'git mv src/a.ts src/b.ts', recorded: ['src/a.ts', 'src/b.ts'] }],
    ['a file outside of the project', { run: `${SED}; rm /work/other.ts`, ...A }],
    [
      'a removal that is left open beside a list that is cut',
      { run: `${SED}; rm src/old.ts | cat`, ...A, changed: { complete: undefined, more: 2 } },
    ],
    ['other commands beside it', { run: 'npm run build', ...A, changed: { shared: true } }],
  ];
  it.each(TWICE)('count once when a hook told them before the transcript: %s', (_, step) => {
    const seen = (twice?: true) => {
      const { changes, story } = view(
        { edit: 'src/a.ts' },
        { edit: 'src/old.ts' },
        { ...step, twice },
      );
      return {
        story,
        glance: changes.glance,
        unread: changes.unread?.text,
        files: changes.files.map(({ lastChangedAt, lastChangeSeq, ...file }) => file),
      };
    };
    expect(seen(true)).toEqual(seen());
  });

  it('are counted without lines when other commands ran at the same time', () => {
    const seen = view({ run: 'npm run build', recorded: ['a.ts'], changed: { shared: true } });
    expect(seen.changes.files).toMatchObject([{ inferred: true, linesUnknown: true }]);
  });
});

describe('the folder of a command that its hook did not know', () => {
  const FOLDERS = { hook: undefined, rollout: `${ROOT}/till` };

  function seen(
    channels: Array<keyof typeof FOLDERS>,
    command = 'echo 5 > a.txt; echo 6 >> a.txt; rm b.txt',
    folders: Record<keyof typeof FOLDERS, string | undefined> = FOLDERS,
    isRecorded = true,
    earlier: string[] = [],
  ) {
    const b = new EventBuilder('codex:folders');
    const state = createInitialState({
      sessionId: 'codex:folders',
      provider: 'codex',
      providerSessionId: 'folders',
      cwd: ROOT,
    });
    const before = [
      b.sessionStarted(ROOT),
      b.turnStarted('Open the till'),
      ...(isRecorded ? b.edit('c0', `${ROOT}/b.txt`, 3, 1) : []),
      ...earlier.flatMap((run, i) => b.command(`e${i}`, run, '', { exitCode: 0 })),
      ...b.command('t0', 'npx vitest run', '  Tests  3 passed (3)\n', { exitCode: 0 }),
    ];
    const events = channels.flatMap((channel) => {
      const source = { provider: 'codex' as const, channel };
      const printed = { outputExcerpt: '', outputChars: 0, truncated: false };
      const result = { kind: 'command' as const, exit: { observation: 'unknown' as const } };
      return [
        b.toolCalled('c1', 'Bash', { kind: 'command', command, cwd: folders[channel] }),
        b.toolCompleted('c1', 'Bash', { ...result, ...printed }),
      ].map((event) => ({ ...event, id: `${event.id}:${channel}`, source }));
    });
    for (const event of [...before, ...events]) applyEvent(state, event);
    return {
      files: Object.keys(state.files).sort(),
      gone: Object.values(state.files).flatMap(({ path, gone }) => (gone ? [path] : [])),
      count: state.counters.filesChanged,
      touched: state.turns[0]?.filesTouched.toSorted(),
      perhaps: (state.unreadChanges ?? []).map(({ path }) => path),
      outdated: state.verifications.map(({ stale }) => stale),
    };
  }

  it('is where the files that it names are, as soon as the record gives it', () => {
    const files = ['b.txt', 'till/a.txt', 'till/b.txt'].map((name) => `${ROOT}/${name}`);
    expect(seen(['rollout'])).toMatchObject({ files, count: 3, touched: files });
    expect(seen(['hook', 'rollout'])).toEqual(seen(['rollout']));
  });

  it.each([
    ['rm b.txt', 'b.txt'],
    ['mv b.txt c.txt', undefined],
  ])('is where a step puts files back, so that none is there again in another: %s', (run, gone) => {
    const after = (channels: Array<keyof typeof FOLDERS>) =>
      seen(channels, 'git checkout .', FOLDERS, true, [run]);
    expect(after(['hook'])).not.toEqual(after(['rollout']));
    expect(after(['hook', 'rollout'])).toEqual(after(['rollout']));
    expect(after(['rollout']).gone).toEqual(gone ? [`${ROOT}/${gone}`] : []);
  });

  it('outdates no run when the files turn out to lie in the temporary folder', () => {
    const [command, folders] = ['echo 5 > a.ts', { hook: undefined, rollout: '/tmp/try' }];
    // Beside a recorded file, what only words name outdates nothing anyway.
    const alone = (channels: Array<keyof typeof FOLDERS>) =>
      seen(channels, command, folders, false);
    expect(alone(['hook', 'rollout'])).toEqual(alone(['rollout']));
    expect(alone(['rollout']).outdated).toEqual([false]);
  });

  /** Commands one after the other, each told by a hook without its folder and then by its record. */
  function reading(cwd: string, commands: string[]) {
    const b = new EventBuilder('codex:folders');
    const before = [b.sessionStarted(ROOT), b.turnStarted('Go')];
    const result = {
      kind: 'command' as const,
      exit: { code: 0, observation: 'explicit' as const },
    };
    const events = commands.flatMap((command, i) =>
      (['hook', 'rollout'] as const).flatMap((channel) => {
        const input = { kind: 'command' as const, command };
        const passed = command.includes('vitest') ? '  Tests  3 passed (3)\n' : '';
        const printed = { outputExcerpt: passed, outputChars: passed.length, truncated: false };
        const isRecord = channel === 'rollout' && !passed;
        return [
          b.toolCalled(`c${i}`, 'Bash', isRecord && i > 0 ? { ...input, cwd } : input),
          b.toolCompleted(`c${i}`, 'Bash', { ...result, ...printed }),
        ].map((e) => ({ ...e, id: `${e.id}:${channel}`, source: { ...e.source, channel } }));
      }),
    );
    const state = createInitialState({
      sessionId: 'codex:folders',
      provider: 'codex',
      providerSessionId: 'folders',
      cwd: ROOT,
    });
    const from = process.cpuUsage();
    for (const event of [...before, ...events]) applyEvent(state, event);
    const { user, system } = process.cpuUsage(from);
    return { b, state, time: user + system };
  }

  it('leaves a file of the same name as it was before that command', () => {
    const twice = 'mv x.ts a.ts; mv y.ts a.ts';
    const { b, state } = reading('/tmp/try', ['echo 1 > a.ts', 'npx vitest run', twice]);
    expect(state.files[`${ROOT}/a.ts`]).toMatchObject({ lastCallId: 'c0', changeCount: 1 });
    expect(state.files['/tmp/try/a.ts']).toMatchObject({ lastCallId: 'c2' });
    expect(state.turns[0]?.filesTouched).toEqual([`${ROOT}/a.ts`, '/tmp/try/a.ts']);
    expect(state.verifications.map(({ stale }) => stale)).toEqual([false]);
    // The run is current again, so the next edit outdates it as any other.
    for (const event of b.edit('c3', `${ROOT}/b.ts`, 1, 0)) applyEvent(state, event);
    expect(state.verifications.map(({ stale }) => stale)).toEqual([true]);
  });

  it('leaves a file alone that another command wrote since', () => {
    const b = new EventBuilder('codex:folders');
    const state = createInitialState({
      sessionId: 'codex:folders',
      provider: 'codex',
      providerSessionId: 'folders',
      cwd: ROOT,
    });
    const read = (id: string, channel: 'hook' | 'rollout', second: number, cwd?: string) => {
      const ts = `2026-08-16T10:31:${second}.000Z`;
      const command = { kind: 'command' as const, command: 'echo 1 > a.ts', cwd };
      for (const event of [b.toolCalled(id, 'Bash', command), ...b.command(id, 'x', '').slice(1)])
        applyEvent(state, {
          ...event,
          id: `${event.id}:${channel}`,
          ts,
          source: { ...event.source, channel },
        });
    };
    const copies = () =>
      Object.values(state.activities).flatMap(({ callId, filesBefore = [] }) =>
        filesBefore.map(() => callId),
      );
    for (const event of [b.sessionStarted(ROOT), b.turnStarted('Go')]) applyEvent(state, event);
    read('c0', 'hook', 20);
    // It ran before that one, and is read after it.
    read('c1', 'hook', 10);
    read('c2', 'hook', 30);
    read('c1', 'rollout', 10, '/tmp/try');
    expect(state.files[`${ROOT}/a.ts`]).toMatchObject({ lastCallId: 'c2', changeCount: 3 });
    // As it was before stands only where the folder can still turn out to be another one.
    expect(copies()).toEqual(['c2']);
    read('c2', 'rollout', 30, ROOT);
    read('c3', 'hook', 40, ROOT);
    read('c4', 'rollout', 50);
    expect(copies()).toEqual([]);
  });

  it('is found without a look at all files for each of many commands', () => {
    const commands = Array.from({ length: 1500 }, (_, i) => `echo ${i} > note${i}.ts`);
    expect(Object.keys(reading(`${ROOT}/till`, commands).state.files)).toHaveLength(1500);
    const least = (cwd: string) => Math.min(...[1, 2, 3].map(() => reading(cwd, commands).time));
    expect(least(`${ROOT}/till`)).toBeLessThan(5 * least(ROOT));
  });
});
