import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { commandWrites } from '../shell/commandWrites.ts';
import { type DidWrite, judgeCommand, withoutOthersQuestions } from './didWrite.ts';

/** How the files of a command that ended with this code went, in the order of its words. */
function judge(command: string, prints: string, code = 1): DidWrite[] {
  const { files, steps = [] } = commandWrites(command, '/repo');
  const result = { kind: 'command', exit: { observation: 'explicit', code } };
  const e = { kind: 'tool.completed', isError: code !== 0 };
  const said = { ...e, result: { ...result, outputExcerpt: prints } } as StoredEvent;
  return files.map(judgeCommand(steps, said).did);
}

const NO_FILE = 'No such file or directory';

describe('two questions on one line, of which nobody saw the answers', () => {
  const asks = (file: string, does = 'rm: remove regular file') => `${does} '${file}'? `;
  it.each([
    ['rm src/a.ts src/b.ts; ls', asks('src/a.ts') + asks('src/b.ts'), 'src'],
    ['rm src/a.ts; rm src/b.ts', asks('src/a.ts') + asks('src/b.ts'), ''],
    [
      'mv x.ts src/a.ts; mv y.ts src/b.ts; ls',
      asks('src/a.ts', 'mv: overwrite') + asks('src/b.ts', 'mv: overwrite'),
      'src',
    ],
  ])('say nothing of either file: %s', (command, questions, rest) => {
    expect(judge(command, `${questions}${rest}`, 0)).toEqual(['open', 'open']);
  });

  it('leave a complaint behind them readable', () => {
    const said = `${asks('src/a.ts')}${asks('src/b.ts')}rm: cannot remove 'src/b.ts': Permission denied`;
    expect(judge('rm src/a.ts src/b.ts', said)).toEqual(['yes', 'no']);
  });
});
/** Said by the last step of a command that ends with `ls no`. */
const NO = `\nls: no: ${NO_FILE}`;

describe('what a complaint names', () => {
  it.each<[string, string, DidWrite]>([
    ['rm src/a.ts; ls no', `rm: src/a.ts: ${NO_FILE}${NO}`, 'missing'],
    ['rm src/a.ts; ls no', `/bin/rm: cannot remove 'src/a.ts': Permission denied${NO}`, 'no'],
    ['cd app; rm ../src/a.ts; ls no', `rm: ../src/a.ts: ${NO_FILE}${NO}`, 'missing'],
    ['rm ./a.ts; ls no', `rm: ./a.ts: ${NO_FILE}${NO}`, 'missing'],
    ['rm "src/a b.ts"; ls no', `rm: src/a b.ts: ${NO_FILE}${NO}`, 'missing'],
    ['make; rm src/a.ts; ls no', `mv: src/a.ts: ${NO_FILE}${NO}`, 'yes'],
    // No step has this name: another program can have said it, or ours in other words.
    ['make; rm src/a.ts; ls no', `rm: lib/a.ts: ${NO_FILE}${NO}`, 'open'],
    ['sort no && rm src/a.ts; ls no', `sort: ${NO_FILE}${NO}`, 'no'],
    ['sort no | tail -1 && rm src/a.ts; make', 'usage: rm [-f | -i] [-dIPRrvWx] file ...', 'open'],
    ['rm src/a.ts; cat src/a.ts', `cat: src/a.ts: ${NO_FILE}`, 'yes'],
    ['git rm src/a.ts; git commit -m x', "rm 'src/a.ts'\nfatal: unable to write a new file", 'yes'],
    ['git rm -q src/a.ts; git commit -m x', 'fatal: unable to write a new file', 'open'],
    ['git rm src/a.ts; ls no', `fatal: not a git repository${NO}`, 'missing'],
    ['make no && rm src/a.ts && ls', "make: *** No rule to make target `no'.  Stop.", 'no'],
    ['make && rm src/a.ts && ls no', `make: Nothing to be done for \`all'.${NO}`, 'yes'],
  ])('%s, %s', (command, prints, expected) => {
    expect(judge(command, prints)).toEqual([expected]);
  });

  it.each(['lib/a.ts', 'src/a.tsx', 'src/a.ts.bak', 'my-src/a.ts'])(
    'is not about another file than %s',
    (name) => {
      const prints = `rm: ${name}: ${NO_FILE}${NO}`;
      expect(judge(`rm src/a.ts ${name}; ls no`, prints)).toEqual(['yes', 'missing']);
    },
  );
});

describe('several steps', () => {
  it.each<[string, string, number, DidWrite[]]>([
    // Each complaint is about the step that has most of its names.
    [
      'mv a.ts no/; mv b.ts no/',
      `mv: rename a.ts to no/: ${NO_FILE}\nmv: rename b.ts to no/: ${NO_FILE}`,
      1,
      ['missing', 'missing'],
    ],
    // One complaint that fits two steps.
    ['rm a.ts; rm a.ts', `rm: a.ts: ${NO_FILE}`, 1, ['open']],
    ['cd web; cd web; rm a.ts', `bash: line 0: cd: web: ${NO_FILE}`, 0, ['yes']],
    ['mv a.ts lib; mv b.ts lib; ls', `mv: lib: ${NO_FILE}`, 0, ['open', 'open']],
    // The exit code tells which of the steps failed that say nothing.
    ['make && rm a.ts && make install', '', 2, ['open']],
    ['make && rm a.ts', '', 2, ['no']],
    ['make && rm a.ts', '', 0, ['yes']],
    ['make || rm a.ts', '', 0, ['open']],
    ['make | tail -1; rm a.ts; exit 3', '', 3, ['yes']],
    ['make || exit 1; rm a.ts; exit 0', '', 0, ['yes']],
    ['if make; then rm a.ts; fi; ls', '', 0, ['open']],
    ['{ make && rm a.ts; } || ls', '', 0, ['open']],
    ['(make; exit 1) && rm a.ts; ls', '', 0, ['no']],
    ['set -e; make; rm a.ts; ls', '', 1, ['no']],
    ['set -o pipefail; make | cat && rm a.ts', '', 1, ['no']],
    ['make | cat && rm a.ts', '', 1, ['open']],
  ])('%s, %s, %i', (command, prints, code, expected) => {
    expect(judge(command, prints, code)).toEqual(expected);
  });
});

describe('a question in the output', () => {
  const read = (command: string, prints: string) => {
    const { files, steps = [] } = commandWrites(command, '/repo');
    const exit = { observation: 'inferred-success' };
    const result = { kind: 'command', exit, outputExcerpt: prints };
    const said = { kind: 'tool.completed', result } as StoredEvent;
    return files.map(judgeCommand(steps, withoutOthersQuestions(said, steps)).did);
  };

  it.each([
    ['rm src/a.ts; cat TODO.md', 'remove src/a.ts?'],
    ['rm src/a.ts; cat TODO.md', "rm: remove regular file 'src/a.ts'?"],
    ['rm "src/a b.ts"; ls', "rm: remove regular file 'src/a b.ts'?"],
    ['rm src/[ab].ts; ls', 'remove src/b.ts?'],
    ['rm $OLD src/a.ts; ls', 'remove src/c.ts?'],
    ['rm -r src/a.ts; ls', 'remove src/a.ts/b.ts?'],
    ['rm src/a.ts; ls', 'remove [contents suppressed]?'],
    // What stands behind it can be of the next step.
    ['rm src/a.ts; ls', 'remove what is not asked for? src'],
    ['rm src/a.ts; ls', 'remove what is not asked for? '],
  ])('leaves open what is asked of a step: %s, %s', (command, prints) => {
    expect(read(command, prints).at(-1)).toBe('open');
  });

  it.each([
    ['rm src/a.ts; cat TODO.md', 'remove the old rates?'],
    ['rm src/a.ts; cat TODO.md', 'Notes\noverwrite lib/b.ts?\nremove it?'],
    ['rm -f src/a.ts; gh issue view 3', 'title: replace the table?'],
    ['git rm -q src/a.ts; cat TODO.md', 'remove a.ts?'],
  ])('is of others when it names no file of a step: %s, %s', (command, prints) => {
    expect(read(command, prints)).toEqual(['yes']);
  });

  it('is no complaint that ends like one', () => {
    expect(read('rm src/a.ts; ls', 'rm: src/a.ts: What is that?')).toEqual(['missing']);
  });
});

describe('the time it takes', () => {
  const names = Array.from({ length: 200 }, (_, n) => `${'a/'.repeat(n % 50)}a`);
  const deep = Array.from({ length: 200 }, (_, n) => `${'a/'.repeat(200)}file${n}.ts`);

  it.each<[string, string, string]>([
    ['one long line that repeats a part of 200 names', `rm ${names.join(' ')}`, 'a/'.repeat(4000)],
    ['200 names in one line', `rm ${deep.join(' ')}`, deep.join(' ').slice(0, 8000)],
    ['many complaints', `rm ${deep.join(' ')}`, deep.slice(0, 20).join('\nrm: ')],
    ['many marks', `rm ${deep.join(' ')}`, `${'(eval):1: parse error '.repeat(400)}`],
    ['many blanks', `rm a ${' '.repeat(100_000)}x`, 'a'],
    ['many patterns', deep.map((name) => `ls ${name}*`).join('; '), `${deep[0]}*`],
    ['many steps', deep.map((name) => `rm ${name}`).join('; '), 'a/a '.repeat(2000)],
  ])('stays far below a second for %s', (_, command, text) => {
    const { files, steps = [] } = commandWrites(command, '/repo');
    const e = { kind: 'tool.failed', cause: 'error', errorExcerpt: `rm: ${text}` };
    const exit = { observation: 'explicit', code: 1 };
    const from = process.cpuUsage().user;
    const { did } = judgeCommand(steps, { ...e, exit } as StoredEvent);
    for (const write of files) did(write);
    expect((process.cpuUsage().user - from) / 1000).toBeLessThan(300);
  });

  it('does not grow with the names when many questions are asked', () => {
    const outputExcerpt = 'remove what is not here?\n'.repeat(8000);
    const said = { kind: 'tool.completed', result: { kind: 'command', outputExcerpt } };
    const spent = (count: number) => {
      const removals = deep.slice(0, count).map((name) => `rm ${name}`);
      const { steps = [] } = commandWrites(removals.join('; '), '/repo');
      expect(steps).toHaveLength(count);
      const from = process.cpuUsage().user;
      for (let n = 0; n < 10; n += 1) withoutOthersQuestions(said as StoredEvent, steps);
      return process.cpuUsage().user - from;
    };
    // The least of some runs, because other programs and the first runs cost time too.
    const least = (count: number) => Math.min(...[1, 2, 3, 4].map(() => spent(count)));
    expect(least(200) / least(20)).toBeLessThan(4);
  });
});
