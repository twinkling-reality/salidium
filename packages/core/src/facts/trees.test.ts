import { describe, expect, it } from 'vitest';
import { sessionFrom, type Tell } from '../testing/examplePagesBuilder.ts';
import { recordedLines } from './copied.ts';
import { projectFolder } from './trees.ts';
import { wordsIn } from './words.ts';

const say = wordsIn('UTC');
const MAIN = '/repo/app';
const COPY = `${MAIN}/.claude/worktrees/apart`;
const THIS = 'No file changes in this folder are recorded.';

const ran =
  (id: string, command: string, cwd: string): Tell =>
  (b) => [
    b.toolCalled(id, 'Bash', { kind: 'command', command, cwd }),
    b.toolCompleted(id, 'Bash', {
      kind: 'command',
      exit: { code: 0, observation: 'explicit' },
      outputExcerpt: '',
      outputChars: 0,
      truncated: false,
    }),
  ];
const edited =
  (path: string): Tell =>
  (b) => [b.edit(path, path, 1, 0)];
/** Where the daemon found a changed file, on the disk. */
const found =
  (path: string, root: string, mainRoot?: string): Tell =>
  (b) => [
    b.raw({
      id: `found:${path}`,
      kind: 'file.located',
      files: [{ path, repository: { root, path: 'x', ...(mainRoot ? { mainRoot } : {}) } }],
    }),
  ];
const session = (cwd: string, ...tells: Tell[]) =>
  sessionFrom((b) => [
    b.sessionStarted(cwd),
    b.turnStarted('Do it'),
    ...tells.flatMap((tell) => [...tell(b)]),
  ]);

describe('the name of the project', () => {
  it('is that of the main folder, also where only the folder of a copy is recorded', () => {
    for (const cwd of [MAIN, COPY, `${COPY}/packages/ui`, `${MAIN}/.worktrees/two`])
      expect(session(cwd).page.project, cwd).toBe('app');
    expect(projectFolder('/repo/worktrees/app')).toBe('/repo/worktrees/app');
  });
});

describe('changes in another working tree of the project', () => {
  const line = (...tells: Tell[]) => {
    const { page } = session(MAIN, ...tells);
    return recordedLines(say, page).find((one) => one.startsWith('Changes: '));
  };

  it('are named with their folder when only the words of a command tell of them', () => {
    const [apart, second] = [
      ran('c1', "sed -i '' 's/1/2/' src/a.ts", COPY),
      ran('c2', 'echo x >> README.md', `${MAIN}/.claude/worktrees/second`),
    ];
    expect(line(apart)).toBe(`Changes: ${THIS} Possibly 1 file in another folder, “apart”.`);
    expect(line(apart, second)).toBe(
      `Changes: ${THIS} Possibly 2 files in other folders, “apart” and “second”.`,
    );
    expect(line(ran('c1', 'cd .worktrees/b && echo x > a.txt', MAIN))).toBe(
      `Changes: ${THIS} Possibly 1 file in another folder, “b”.`,
    );
    const { page, row } = session(MAIN, apart);
    expect(page.files.outside?.paths).toEqual([`${COPY}/src/a.ts`]);
    // A line of the list says nothing that is only possible.
    expect(row.outside).toBeUndefined();
    // What an install leaves behind counts there no more than here.
    expect(line(ran('c1', 'echo x > node_modules/a.js', COPY))).toBe(
      'Changes: No file changes are recorded.',
    );
  });

  it('are counted beside those of this folder', () => {
    const [here, there] = [edited(`${MAIN}/a.ts`), edited(`${COPY}/b.ts`)];
    expect(line(here, there)).toBe('Changes: 1 file, +1 line. 1 file in another folder, “apart”.');
    expect(line(here, there, edited('/repo/shared/b.ts'))).toBe(
      'Changes: 1 file, +1 line. 1 file outside the project and 1 file in another folder, “apart”.',
    );
    expect(line(here, there, ran('c1', 'echo x >> README.md', COPY))).toBe(
      'Changes: 1 file, +1 line. 1 file and possibly 1 more in another folder, “apart”.',
    );
    const many = ['a', 'b', 'c', 'd', 'e'].map((name) =>
      edited(`${MAIN}/.claude/worktrees/${name}/a.ts`),
    );
    expect(line(here, ...many)).toBe(
      'Changes: 1 file, +1 line. 5 files in other folders, “a”, “b”, “c” and 2 more.',
    );
    // Another agent begins in the folder of the session, so it sees those that lie below it.
    const unseen = (cwd: string) =>
      say.unseen({ ...session(cwd, here, there).page, ask: { can: 'start' } });
    expect(unseen(MAIN)).toBeUndefined();
    expect(unseen(COPY)).toBe('It cannot see 1 changed file outside the project.');
  });

  it('are the changes of the page when none lies in the folder of the session', () => {
    const [here, there] = [`${MAIN}/src/a.ts`, `${COPY}/src/b.ts`];
    const told = (cwd: string, ...tells: Tell[]) => {
      const { files } = session(cwd, ...tells).page;
      return [files.list.map(({ path }) => path), say.folder(files), say.outside(files)];
    };
    // A page that is made from the record alone says the same as one of a session that was watched.
    for (const place of [found(there, COPY, MAIN), () => []]) {
      expect(told(MAIN, edited(there), place)).toEqual([
        [there],
        'In another folder, “apart”.',
        undefined,
      ]);
      // One edit of a helper in a folder of its own does not make that the folder of the session.
      expect(told(MAIN, edited(here), edited(there), place)).toEqual([
        ['src/a.ts'],
        undefined,
        '1 file in another folder, “apart”',
      ]);
      expect(told(COPY, edited(there), place, edited(here))).toEqual([
        ['src/b.ts'],
        undefined,
        '1 file in another folder, “app”',
      ]);
    }
  });

  it('lie in no other folder when the session took place in a part of the same one', () => {
    const cwd = `${COPY}/lab/cart`;
    const outside = (path: string, ...before: Tell[]) =>
      say.outside(session(cwd, ...before, edited(`${cwd}/a.ts`), edited(path)).page.files);
    const ofItsOwn: Tell = (b) => [
      b.raw({ id: 'g', kind: 'git.snapshot', branch: 'main', head: '0a1b2c3', repoRoot: cwd }),
    ];
    for (const before of [[], [ofItsOwn]])
      expect(outside(`${COPY}/lab/notes.md`, ...before)).toBe('1 file outside the project');
    expect(outside(`${MAIN}/a.ts`)).toBe('1 file in another folder, “app”');
    // A repository of its own there has nothing to do with the one around it.
    expect(outside(`${MAIN}/a.ts`, ofItsOwn)).toBe('1 file outside the project');
    for (const before of [[], [ofItsOwn]])
      expect(outside(`${cwd}/.claude/worktrees/second/a.ts`, ...before)).toBe(
        '1 file in another folder, “second”',
      );
  });

  it('are known by their place when a person made that folder', () => {
    const path = '/repo/app-second/a.ts';
    const outside = (...tells: Tell[]) =>
      say.outside(session(MAIN, edited(`${MAIN}/a.ts`), edited(path), ...tells).page.files);
    expect(outside(found(path, '/repo/app-second', MAIN))).toBe(
      '1 file in another folder, “app-second”',
    );
    expect(outside()).toBe('1 file outside the project');
    // A working tree of another project.
    expect(outside(found(path, '/repo/app-second', '/repo/other'))).toBe(
      '1 file outside the project',
    );
  });
});
