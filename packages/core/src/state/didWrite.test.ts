import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { commandWrites } from '../shell/commandWrites.ts';
import { judgeWrites } from './didWrite.ts';

function judge(command: string, prints: string): string[] {
  const result = { kind: 'command', exit: { observation: 'explicit', code: 1 } };
  const writes = commandWrites(command, '/repo');
  const did = judgeWrites(command, writes, {
    kind: 'tool.completed',
    isError: true,
    result: { ...result, outputExcerpt: prints },
  } as StoredEvent);
  return writes.files.map(did);
}

describe('what a complaint names', () => {
  it.each<[string, string, boolean]>([
    ['rm src/a.ts; ls no', 'rm: src/a.ts: No such file or directory', true],
    ['rm src/a.ts; ls no', "/bin/rm: cannot remove '/repo/src/a.ts': Permission denied", true],
    ['cd app; rm ../src/a.ts; ls no', 'rm: ../src/a.ts: No such file or directory', true],
    ['rm ./a.ts; ls no', 'rm: ./a.ts: No such file or directory', true],
    ['rm "src/a b.ts"; ls no', 'rm: src/a b.ts: No such file or directory', true],
    ['rm src/a.ts; ls no', 'rm: lib/a.ts: No such file or directory', false],
    ['rm src/a.ts; ls no', 'rm: src/a.tsx: No such file or directory', false],
    ['rm src/a.ts; ls no', 'rm: src/a.ts.bak: No such file or directory', false],
    ['rm src/a.ts; ls no', 'rm: my-src/a.ts: No such file or directory', false],
    ['rm src/a.ts; ls no', 'mv: src/a.ts: No such file or directory', false],
    ['rm src/a.ts; cat src/a.ts', 'cat: src/a.ts: No such file or directory', false],
    ['git rm src/a.ts; git commit -m x', 'fatal: unable to write a new file', false],
    ['git rm src/a.ts; ls no', 'fatal: not a git repository', true],
    ['make no && rm src/a.ts && ls', "make: *** No rule to make target `no'.  Stop.", true],
    ['make && rm src/a.ts && ls no', "make: Nothing to be done for `all'.", false],
  ])('%s, %s', (command, prints, denied) => {
    expect(judge(command, prints)).toEqual([denied ? 'no' : 'yes']);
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
    const writes = commandWrites(command, '/repo');
    const e = { kind: 'tool.failed', cause: 'error', errorExcerpt: `rm: ${text}` };
    const exit = { observation: 'explicit', code: 1 };
    const from = performance.now();
    const did = judgeWrites(command, writes, { ...e, exit } as StoredEvent);
    for (const write of writes.files) did(write);
    expect(performance.now() - from).toBeLessThan(300);
  });
});
